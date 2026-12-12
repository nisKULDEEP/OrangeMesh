import { randomUUID } from 'node:crypto';
import { createServer, connect as tlsConnect } from 'node:tls';
import type { Server, TLSSocket, PeerCertificate } from 'node:tls';
import type { Socket, NetConnectOpts } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { hasConfiguredLocalAddress, isApprovedPeerAddress, requireConfiguredLocalAddress } from '../phase0/network.ts';
import type { Phase0ProbeConfiguration } from '../phase0/network.ts';
import type { MeshRpcChunkEmitter, MeshRpcHandler, MeshRpcRequest, MeshRpcResponse } from './rpc.ts';
import { MeshProtocolError } from './protocol.ts';
import type { MeshErrorCode } from './protocol.ts';

const sessionTimeoutMs = 10_000;
const defaultRequestTimeoutMs = 5 * 60 * 1000;
const maxRequestTimeoutMs = 30 * 60 * 1000;
const maxLineBytes = 256 * 1024;
const maxChunkBytes = 16 * 1024;

export interface MeshRpcCaller {
  call(type: string, payload: unknown): Promise<unknown>;
  callStream?(type: string, payload: unknown, onChunk: (chunk: string) => void): Promise<unknown>;
}

type PendingCall = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  readonly timeoutMs: number;
  readonly onChunk?: (chunk: string) => void;
  lastSequence: number;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequest(value: unknown): value is MeshRpcRequest {
  return isObject(value) && value.v === 1 && typeof value.requestId === 'string' &&
    /^[0-9a-f-]{36}$/i.test(value.requestId) && typeof value.type === 'string' &&
    value.type.length > 0 && value.type.length <= 64 && 'payload' in value;
}

function isResponse(value: unknown): value is MeshRpcResponse {
  return isObject(value) && value.v === 1 && typeof value.requestId === 'string' &&
    /^[0-9a-f-]{36}$/i.test(value.requestId) && typeof value.ok === 'boolean';
}

function requestTimeout(payload: unknown): number {
  if (isObject(payload) && typeof payload.deadlineAt === 'string') {
    const remaining = Date.parse(payload.deadlineAt) - Date.now();
    if (Number.isFinite(remaining)) return Math.max(1_000, Math.min(remaining, maxRequestTimeoutMs));
  }
  return defaultRequestTimeoutMs;
}

function peerAddress(socket: Socket): string | undefined {
  const address = socket.remoteAddress;
  return address?.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

function writeLine(socket: TLSSocket, value: MeshRpcRequest | MeshRpcResponse | Record<string, unknown>): void {
  const line = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
    throw new MeshProtocolError('LIMIT_EXCEEDED', 'Session message is too large');
  }
  socket.write(line, 'utf8');
}

function sessionError(error: unknown): MeshProtocolError {
  return error instanceof MeshProtocolError
    ? error
    : new MeshProtocolError('UNAVAILABLE', 'Peer session closed');
}

export class MeshRpcSession implements MeshRpcCaller {
  private readonly socket: TLSSocket;
  private readonly handler: MeshRpcHandler;
  public readonly peerFingerprint: string;
  private readonly pending = new Map<string, PendingCall>();
  private readonly closeHandlers = new Set<(error?: Error) => void>();
  private buffer = '';
  private closed = false;

  public constructor(socket: TLSSocket, handler: MeshRpcHandler, peerFingerprint: string) {
    this.socket = socket;
    this.handler = handler;
    this.peerFingerprint = peerFingerprint;
  }

  public start(): void {
    this.socket.setEncoding('utf8');
    this.socket.setTimeout(0);
    this.socket.on('data', (chunk: string) => this.consume(chunk));
    this.socket.on('error', (error: Error) => this.close(error));
    this.socket.on('close', () => this.close());
  }

  public onClose(handler: (error?: Error) => void): void {
    this.closeHandlers.add(handler);
  }

  public async call(type: string, payload: unknown): Promise<unknown> {
    return await this.callInternal(type, payload);
  }

  public async callStream(type: string, payload: unknown, onChunk: (chunk: string) => void): Promise<unknown> {
    return await this.callInternal(type, payload, onChunk);
  }

  private async callInternal(type: string, payload: unknown, onChunk?: (chunk: string) => void): Promise<unknown> {
    if (this.closed) throw new MeshProtocolError('UNAVAILABLE', 'Peer session is not connected');
    const requestId = randomUUID();
    const request: MeshRpcRequest = { v: 1, requestId, type, payload };
    return await new Promise<unknown>((resolve, reject) => {
      const timeout = (): void => {
        this.pending.delete(requestId);
        reject(new MeshProtocolError('UNAVAILABLE', 'Peer session request timed out', true));
      };
      const timer = setTimeout(timeout, requestTimeout(payload));
      const pending: PendingCall = { resolve, reject, timer, timeoutMs: requestTimeout(payload), lastSequence: -1, ...(onChunk === undefined ? {} : { onChunk }) };
      this.pending.set(requestId, pending);
      try {
        writeLine(this.socket, request);
      } catch (error: unknown) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  public close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new MeshProtocolError('UNAVAILABLE', error?.message ?? 'Peer session closed', true));
    }
    this.pending.clear();
    this.socket.destroy();
    for (const handler of this.closeHandlers) handler(error);
    this.closeHandlers.clear();
  }

  private consume(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > maxLineBytes) {
      this.close(new Error('Peer session message is too large'));
      return;
    }
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
      if (line.length === 0) continue;
      void this.handleLine(line);
    }
  }

  private async handleLine(line: string): Promise<void> {
    try {
      const value: unknown = JSON.parse(line);
      if (isResponse(value)) {
        this.handleResponse(value);
        return;
      }
      if (!isRequest(value)) throw new MeshProtocolError('INVALID_REQUEST', 'Peer session envelope is invalid');
      try {
        let sequence = 0;
        const emit: MeshRpcChunkEmitter = (chunk: string): void => {
          if (typeof chunk !== 'string' || chunk.length === 0 || Buffer.byteLength(chunk, 'utf8') > maxChunkBytes) {
            throw new MeshProtocolError('LIMIT_EXCEEDED', 'Stream chunk is too large');
          }
          writeLine(this.socket, { v: 1, requestId: value.requestId, ok: true, stream: true, done: false, sequence, chunk });
          sequence += 1;
        };
        const result = await this.handler(value, this.peerFingerprint, emit);
        writeLine(this.socket, { v: 1, requestId: value.requestId, ok: true, result });
      } catch (error: unknown) {
        const protocolError = sessionError(error);
        writeLine(this.socket, {
          v: 1,
          requestId: value.requestId,
          ok: false,
          error: { code: protocolError.code, retryable: protocolError.retryable, message: protocolError.message },
        });
      }
    } catch (error: unknown) {
      this.close(sessionError(error));
    }
  }

  private handleResponse(response: MeshRpcResponse): void {
    const pending = this.pending.get(response.requestId);
    if (pending === undefined) return;
    if (response.ok === true && 'stream' in response && response.stream === true && response.done === false) {
      if (typeof response.sequence !== 'number' || !Number.isInteger(response.sequence) || response.sequence !== pending.lastSequence + 1 || typeof response.chunk !== 'string' || Buffer.byteLength(response.chunk, 'utf8') > maxChunkBytes) {
        this.pending.delete(response.requestId);
        clearTimeout(pending.timer);
        pending.reject(new MeshProtocolError('INVALID_REQUEST', 'Stream chunk envelope is invalid'));
        return;
      }
      pending.lastSequence = response.sequence;
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => {
        this.pending.delete(response.requestId);
        pending.reject(new MeshProtocolError('UNAVAILABLE', 'Peer stream became idle', true));
      }, pending.timeoutMs);
      pending.onChunk?.(response.chunk);
      return;
    }
    this.pending.delete(response.requestId);
    clearTimeout(pending.timer);
    if (response.ok && 'result' in response) pending.resolve(response.result);
    else if (!response.ok && 'error' in response) {
      const knownCodes: readonly MeshErrorCode[] = [
        'INVALID_REQUEST', 'IDENTITY_REJECTED', 'RECORD_REJECTED', 'RECORD_EXPIRED', 'RECORD_STALE',
        'RECORD_CONFLICT', 'DEVICE_REVOKED', 'ENDPOINT_POLICY_REJECTED', 'LIMIT_EXCEEDED', 'UNAUTHORIZED',
        'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RATE_LIMITED', 'TOO_LARGE', 'EXPIRED', 'REVOKED', 'STALE',
        'TASK_STATE', 'DEADLINE_EXCEEDED', 'REPOSITORY_DENIED', 'ADAPTER_DISABLED', 'DAEMON_RESTARTED',
        'UNAVAILABLE', 'INTERNAL_ERROR',
      ];
      const code = knownCodes.includes(response.error.code as MeshErrorCode) ? response.error.code as MeshErrorCode : 'INVALID_REQUEST';
      pending.reject(new MeshProtocolError(code, response.error.message, response.error.retryable));
    }
  }
}

function tlsSessionOptions(configuration: Phase0ProbeConfiguration): Record<string, unknown> {
  return {
    cert: configuration.localCertificate,
    key: configuration.localPrivateKey,
    ca: configuration.peerCertificate,
    minVersion: 'TLSv1.3',
    rejectUnauthorized: true,
  };
}

function validatePeerCertificate(socket: TLSSocket, configuration: Phase0ProbeConfiguration): void {
  if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== configuration.peerFingerprint) {
    throw new MeshProtocolError('UNAUTHORIZED', 'Peer certificate fingerprint mismatch');
  }
}

export async function connectMeshRpcSession(
  configuration: Phase0ProbeConfiguration,
  handler: MeshRpcHandler,
): Promise<MeshRpcSession> {
  requireConfiguredLocalAddress(configuration);
  if (!isApprovedPeerAddress(configuration, configuration.peerAddress)) {
    throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Peer address is not explicitly allowed');
  }
  return await new Promise<MeshRpcSession>((resolve, reject) => {
    const options: NetConnectOpts & Record<string, unknown> = {
      ...tlsSessionOptions(configuration),
      host: configuration.peerAddress,
      port: configuration.port,
      localAddress: configuration.localAddress,
      checkServerIdentity(hostname: string, certificate: PeerCertificate): Error | undefined {
        return checkServerIdentity(hostname, certificate) ??
          (certificate.fingerprint256 === configuration.peerFingerprint ? undefined : new Error('Peer certificate fingerprint mismatch'));
      },
    };
    const socket = tlsConnect(options, () => {
      try {
        socket.setTimeout(0);
        validatePeerCertificate(socket, configuration);
        const session = new MeshRpcSession(socket, handler, socket.getPeerCertificate().fingerprint256);
        session.start();
        resolve(session);
      } catch (error: unknown) {
        socket.destroy();
        reject(error);
      }
    });
    socket.setTimeout(sessionTimeoutMs, () => socket.destroy(new Error('Peer session handshake timed out')));
    socket.once('error', reject);
  });
}

export function createMeshRpcSessionServer(
  configuration: Phase0ProbeConfiguration,
  handler: MeshRpcHandler,
  onSession: (session: MeshRpcSession) => void,
): Server {
  requireConfiguredLocalAddress(configuration);
  const sockets = new Set<Socket>();
  const server = createServer({
    ...tlsSessionOptions(configuration),
    requestCert: true,
    handshakeTimeout: sessionTimeoutMs,
  }, (socket) => {
    try {
      validatePeerCertificate(socket, configuration);
      const session = new MeshRpcSession(socket, handler, socket.getPeerCertificate().fingerprint256);
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      session.onClose(() => sockets.delete(socket));
      session.start();
      onSession(session);
    } catch {
      socket.destroy();
    }
  });
  server.maxConnections = 1;
  server.prependListener('connection', (socket: Socket) => {
    if (!hasConfiguredLocalAddress(configuration) || socket.localAddress !== configuration.localAddress ||
        !isApprovedPeerAddress(configuration, peerAddress(socket))) {
      socket.destroy();
      return;
    }
  });
  server.once('listening', () => {
    const monitor = setInterval(() => {
      if (!hasConfiguredLocalAddress(configuration)) {
        server.close();
        for (const socket of sockets) socket.destroy();
        clearInterval(monitor);
      }
    }, 500);
    server.once('close', () => clearInterval(monitor));
  });
  return server;
}
