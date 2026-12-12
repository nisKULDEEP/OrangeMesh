import { randomUUID } from 'node:crypto';
import { createServer, request as httpsRequest } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import type { Socket } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { ConnectionOptions, PeerCertificate, TLSSocket } from 'node:tls';
import { hasConfiguredLocalAddress, isApprovedPeerAddress, requireConfiguredLocalAddress } from '../phase0/network.ts';
import type { Phase0ProbeConfiguration } from '../phase0/network.ts';
import { MeshProtocolError } from './protocol.ts';
import type { MeshErrorCode } from './protocol.ts';

export type MeshRpcRequest = {
  readonly v: 1;
  readonly requestId: string;
  readonly type: string;
  readonly payload: unknown;
};

export type MeshRpcSuccess = {
  readonly v: 1;
  readonly requestId: string;
  readonly ok: true;
  readonly result: unknown;
};

export type MeshRpcFailure = {
  readonly v: 1;
  readonly requestId: string;
  readonly ok: false;
  readonly error: { readonly code: string; readonly retryable: boolean; readonly message: string };
};

export type MeshRpcStreamChunk = {
  readonly v: 1;
  readonly requestId: string;
  readonly ok: true;
  readonly stream: true;
  readonly done: false;
  readonly sequence: number;
  readonly chunk: string;
};
export type MeshRpcChunkEmitter = (chunk: string) => void;
export type MeshRpcResponse = MeshRpcSuccess | MeshRpcFailure | MeshRpcStreamChunk;
export type MeshRpcHandler = (request: MeshRpcRequest, peerFingerprint: string, emit?: MeshRpcChunkEmitter) => Promise<unknown> | unknown;

const rpcPath = '/mesh/v1/rpc';
const timeoutMs = 5_000;
const maxBodyBytes = 256 * 1024;

function tlsOptions(configuration: Phase0ProbeConfiguration): Pick<ConnectionOptions, 'cert' | 'key' | 'ca' | 'minVersion' | 'rejectUnauthorized'> {
  return {
    cert: configuration.localCertificate,
    key: configuration.localPrivateKey,
    ca: configuration.peerCertificate,
    minVersion: 'TLSv1.3',
    rejectUnauthorized: true,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRpcRequest(value: unknown): MeshRpcRequest {
  if (!isObject(value) || value.v !== 1 || typeof value.requestId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(value.requestId) || typeof value.type !== 'string' ||
      value.type.length === 0 || value.type.length > 64 || !('payload' in value)) {
    throw new MeshProtocolError('INVALID_REQUEST', 'RPC request envelope is invalid');
  }
  return { v: 1, requestId: value.requestId, type: value.type, payload: value.payload };
}

async function readBody(message: IncomingMessage): Promise<string> {
  let body = '';
  message.setEncoding('utf8');
  for await (const chunk of message) {
    body += chunk;
    if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
      throw new MeshProtocolError('LIMIT_EXCEEDED', 'RPC body is too large');
    }
  }
  return body;
}

function writeJson(response: ServerResponse, statusCode: number, value: MeshRpcResponse): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  }).end(body);
}

export function createMeshRpcServer(configuration: Phase0ProbeConfiguration, handler: MeshRpcHandler): Server {
  requireConfiguredLocalAddress(configuration);
  const sockets = new Set<Socket>();
  const server = createServer({
    ...tlsOptions(configuration),
    requestCert: true,
    handshakeTimeout: timeoutMs,
    headersTimeout: timeoutMs,
    requestTimeout: timeoutMs,
  }, async (message, response) => {
    const requestId = randomUUID();
    try {
      if (!hasConfiguredLocalAddress(configuration) || message.method !== 'POST' || message.url !== rpcPath ||
          message.headers['transfer-encoding'] !== undefined || message.headers['content-type'] !== 'application/json') {
        throw new MeshProtocolError('INVALID_REQUEST', 'RPC request path or headers are invalid');
      }
      const parsed = parseRpcRequest(JSON.parse(await readBody(message)));
      const peerFingerprint = message.socket instanceof Object && 'getPeerCertificate' in message.socket
        ? (message.socket as TLSSocket).getPeerCertificate().fingerprint256
        : '';
      const result = await handler(parsed, peerFingerprint);
      writeJson(response, 200, { v: 1, requestId: parsed.requestId, ok: true, result });
    } catch (error: unknown) {
      const protocolError = error instanceof MeshProtocolError
        ? error : new MeshProtocolError('INVALID_REQUEST', 'RPC request could not be processed');
      writeJson(response, protocolError.code === 'LIMIT_EXCEEDED' ? 413 : 400, {
        v: 1, requestId, ok: false,
        error: { code: protocolError.code, retryable: protocolError.retryable, message: protocolError.message },
      });
    }
  });
  server.maxConnections = 16;
  server.setTimeout(timeoutMs, (socket) => socket.destroy());
  server.prependListener('connection', (socket: Socket) => {
    if (!hasConfiguredLocalAddress(configuration) || socket.localAddress !== configuration.localAddress ||
        !isApprovedPeerAddress(configuration, socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.prependListener('secureConnection', (socket: TLSSocket) => {
    if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== configuration.peerFingerprint) socket.destroy();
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

export async function requestMeshRpc(
  configuration: Phase0ProbeConfiguration,
  type: string,
  payload: unknown,
  requestId = randomUUID(),
): Promise<unknown> {
  requireConfiguredLocalAddress(configuration);
  if (!isApprovedPeerAddress(configuration, configuration.peerAddress)) {
    throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Peer address is not explicitly allowed');
  }
  const body = JSON.stringify({ v: 1, requestId, type, payload });
  if (Buffer.byteLength(body) > maxBodyBytes) throw new MeshProtocolError('LIMIT_EXCEEDED', 'RPC body is too large');
  return await new Promise<unknown>((resolve, reject) => {
    const outgoing = httpsRequest({
      ...tlsOptions(configuration), agent: false, hostname: configuration.peerAddress,
      localAddress: configuration.localAddress, port: configuration.port, method: 'POST', path: rpcPath,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(timeoutMs),
      checkServerIdentity(hostname: string, certificate: PeerCertificate): Error | undefined {
        return checkServerIdentity(hostname, certificate) ??
          (certificate.fingerprint256 === configuration.peerFingerprint ? undefined : new Error('Peer certificate fingerprint mismatch'));
      },
    }, (response) => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        responseBody += chunk;
        if (Buffer.byteLength(responseBody) > maxBodyBytes) outgoing.destroy(new MeshProtocolError('LIMIT_EXCEEDED', 'RPC response is too large'));
      });
      response.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(responseBody);
          if (!isObject(parsed) || parsed.v !== 1 || parsed.requestId !== requestId || typeof parsed.ok !== 'boolean') {
            throw new MeshProtocolError('INVALID_REQUEST', 'RPC response envelope is invalid');
          }
          if (parsed.ok === false) {
            const error = parsed.error;
            if (!isObject(error) || typeof error.code !== 'string' || typeof error.retryable !== 'boolean' || typeof error.message !== 'string') {
              throw new MeshProtocolError('INVALID_REQUEST', 'RPC error envelope is invalid');
            }
            const knownCodes: readonly MeshErrorCode[] = [
              'INVALID_REQUEST', 'IDENTITY_REJECTED', 'RECORD_REJECTED', 'RECORD_EXPIRED', 'RECORD_STALE',
              'RECORD_CONFLICT', 'DEVICE_REVOKED', 'ENDPOINT_POLICY_REJECTED', 'LIMIT_EXCEEDED', 'UNAUTHORIZED',
              'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RATE_LIMITED', 'TOO_LARGE', 'EXPIRED', 'REVOKED', 'STALE',
              'TASK_STATE', 'DEADLINE_EXCEEDED', 'REPOSITORY_DENIED', 'ADAPTER_DISABLED', 'DAEMON_RESTARTED',
              'UNAVAILABLE', 'INTERNAL_ERROR',
            ];
            const code: MeshErrorCode = knownCodes.includes(error.code as MeshErrorCode) ? error.code as MeshErrorCode : 'INVALID_REQUEST';
            throw new MeshProtocolError(code, error.message, error.retryable);
          }
          if (!('result' in parsed)) throw new MeshProtocolError('INVALID_REQUEST', 'RPC result is missing');
          resolve(parsed.result);
        } catch (error: unknown) { reject(error); }
      });
      response.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
