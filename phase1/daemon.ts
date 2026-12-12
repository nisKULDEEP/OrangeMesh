import type { DirectoryStore } from './directory.ts';
import { LocalDaemon } from './ipc.ts';
import type { LocalDaemonHandler } from './ipc.ts';
import { MeshProtocolError } from './protocol.ts';

export function createDirectoryDaemonHandler(directory: DirectoryStore): LocalDaemonHandler {
  return (request) => {
    if (request.type === 'directory.lookup') {
      if (typeof request.payload !== 'object' || request.payload === null || Array.isArray(request.payload) ||
          typeof (request.payload as Record<string, unknown>).username !== 'string') {
        throw new MeshProtocolError('INVALID_REQUEST', 'directory.lookup requires a username');
      }
      const username = (request.payload as Record<string, unknown>).username;
      if (typeof username !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'directory.lookup username is invalid');
      return directory.lookup(username);
    }
    if (request.type === 'directory.list') {
      const payload = request.payload;
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        throw new MeshProtocolError('INVALID_REQUEST', 'directory.list payload is invalid');
      }
      const value = payload as Record<string, unknown>;
      return directory.list(typeof value.cursor === 'number' ? value.cursor : 0, typeof value.limit === 'number' ? value.limit : 50);
    }
    if (request.type === 'directory.sync') {
      const payload = request.payload;
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || !Array.isArray((payload as Record<string, unknown>).known)) {
        throw new MeshProtocolError('INVALID_REQUEST', 'directory.sync payload is invalid');
      }
      return directory.sync((payload as { known: readonly { deviceId: string; sequence: number }[] }).known);
    }
    throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported local daemon request');
  };
}

export class MeshDaemon {
  private readonly localDaemon: LocalDaemon;

  public constructor(socketPath: string, token: string, directory: DirectoryStore) {
    this.localDaemon = new LocalDaemon(socketPath, token, createDirectoryDaemonHandler(directory));
  }

  public start(): Promise<void> { return this.localDaemon.start(); }
  public stop(): Promise<void> { return this.localDaemon.stop(); }
}
