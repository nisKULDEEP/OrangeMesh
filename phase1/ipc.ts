import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { MeshProtocolError } from './protocol.ts';

export type LocalDaemonRequest = {
  readonly v: 1;
  readonly token: string;
  readonly type: string;
  readonly payload: unknown;
};

export type LocalDaemonHandler = (request: Omit<LocalDaemonRequest, 'token'>) => Promise<unknown> | unknown;

const maxFrameBytes = 64 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRequest(value: unknown, expectedToken: string): Omit<LocalDaemonRequest, 'token'> {
  if (!isObject(value) || value.v !== 1 || value.token !== expectedToken || typeof value.type !== 'string' ||
      value.type.length === 0 || value.type.length > 64 || !('payload' in value)) {
    throw new MeshProtocolError('UNAUTHORIZED', 'Local daemon request is unauthorized or invalid');
  }
  return { v: 1, type: value.type, payload: value.payload };
}

function removeSocket(path: string): void {
  if (process.platform !== 'win32' && existsSync(path)) unlinkSync(path);
}

export function createLocalDaemonToken(): string {
  return randomBytes(32).toString('base64url');
}

export class LocalDaemon {
  private readonly server: Server;
  private started = false;
  private readonly socketPath: string;
  private readonly token: string;

  public constructor(
    socketPath: string,
    token: string,
    handler: LocalDaemonHandler,
  ) {
    this.socketPath = socketPath;
    this.token = token;
    this.server = createServer((socket) => this.handleConnection(socket, handler));
    this.server.maxConnections = 8;
  }

  public async start(): Promise<void> {
    if (this.started) return;
    removeSocket(this.socketPath);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { this.server.off('listening', onListening); reject(error); };
      const onListening = (): void => { this.server.off('error', onError); resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.socketPath);
    });
    this.started = true;
    if (process.platform !== 'win32') chmodSync(this.socketPath, 0o600);
  }

  public async stop(): Promise<void> {
    if (!this.started) return;
    await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
    removeSocket(this.socketPath);
    this.started = false;
  }

  private handleConnection(socket: Socket, handler: LocalDaemonHandler): void {
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on('data', (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > maxFrameBytes) {
        socket.end(JSON.stringify({ ok: false, error: { code: 'LIMIT_EXCEEDED', message: 'IPC frame is too large' } }) + '\n');
        return;
      }
      const newline = data.indexOf('\n');
      if (newline < 0) return;
      const frame = data.slice(0, newline);
      void this.processFrame(socket, frame, handler);
    });
  }

  private async processFrame(socket: Socket, frame: string, handler: LocalDaemonHandler): Promise<void> {
    try {
      const request = parseRequest(JSON.parse(frame), this.token);
      const result = await handler(request);
      socket.end(JSON.stringify({ ok: true, result }) + '\n');
    } catch (error: unknown) {
      const protocolError = error instanceof MeshProtocolError ? error : new MeshProtocolError('INVALID_REQUEST', 'IPC request is invalid');
      socket.end(JSON.stringify({ ok: false, error: { code: protocolError.code, message: protocolError.message } }) + '\n');
    }
  }
}

export async function requestLocalDaemon(
  socketPath: string,
  token: string,
  type: string,
  payload: unknown,
): Promise<unknown> {
  const frame = JSON.stringify({ v: 1, token, type, payload }) + '\n';
  if (Buffer.byteLength(frame) > maxFrameBytes) throw new MeshProtocolError('LIMIT_EXCEEDED', 'IPC frame is too large');
  return await new Promise<unknown>((resolve, reject) => {
    const socket = connect(socketPath);
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5_000, () => socket.destroy(new MeshProtocolError('LIMIT_EXCEEDED', 'IPC response timed out')));
    socket.on('data', (chunk: string) => { data += chunk; });
    socket.on('error', reject);
    socket.on('close', () => {
      try {
        const response: unknown = JSON.parse(data);
        if (!isObject(response) || response.ok !== true && response.ok !== false) throw new MeshProtocolError('INVALID_REQUEST', 'IPC response is invalid');
        if (response.ok === false) {
          const error = response.error;
          if (!isObject(error) || typeof error.code !== 'string' || typeof error.message !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'IPC error response is invalid');
          throw new MeshProtocolError('UNAUTHORIZED', error.message);
        }
        if (!('result' in response)) throw new MeshProtocolError('INVALID_REQUEST', 'IPC result is missing');
        resolve(response.result);
      } catch (error: unknown) { reject(error); }
    });
    socket.on('connect', () => socket.end(frame));
  });
}
