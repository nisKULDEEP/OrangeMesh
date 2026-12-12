import type { Server as NetServer } from 'node:net';
import { hasConfiguredLocalAddress } from '../network/network.ts';
import type { ProbeConfiguration } from '../network/network.ts';
import type { DirectoryStore } from './directory.ts';
import { MeshDaemon } from './daemon.ts';
import { requestMeshRpc, type MeshRpcHandler } from './rpc.ts';
import { createMeshRpcServer } from './rpc.ts';
import { MeshProtocolError } from './protocol.ts';
import { connectMeshRpcSession, createMeshRpcSessionServer, type MeshRpcSession } from './session.ts';

export type MeshTransportMode = 'https' | 'outbound' | 'session-listener';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function directoryRpcHandler(directory: DirectoryStore): MeshRpcHandler {
  return (request) => {
    if (request.type !== 'directory.sync') throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported peer RPC type');
    if (!isObject(request.payload) || !Array.isArray(request.payload.known)) {
      throw new MeshProtocolError('INVALID_REQUEST', 'directory.sync payload is invalid');
    }
    const known: { deviceId: string; sequence: number }[] = [];
    for (const value of request.payload.known) {
      if (!isObject(value) || typeof value.deviceId !== 'string' || typeof value.sequence !== 'number' ||
          !Number.isSafeInteger(value.sequence) || value.sequence < 0) {
        throw new MeshProtocolError('INVALID_REQUEST', 'directory.sync known entry is invalid');
      }
      known.push({ deviceId: value.deviceId, sequence: value.sequence });
    }
    return directory.sync(known, 50);
  };
}

export class MeshNodeDaemon {
  private readonly localDaemon: MeshDaemon;
  private readonly rpcServer: NetServer | undefined;
  private readonly sessionServer: NetServer | undefined;
  private readonly transportConfiguration: ProbeConfiguration;
  private readonly transportMode: MeshTransportMode;
  private additionalHandler: MeshRpcHandler | undefined;
  private peerSession: MeshRpcSession | undefined;
  private peerReady: Promise<MeshRpcSession> | undefined;
  private resolvePeer: ((session: MeshRpcSession) => void) | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private relistenTimer: NodeJS.Timeout | undefined;
  private stopped = true;

  public constructor(
    transportConfiguration: ProbeConfiguration,
    socketPath: string,
    ipcToken: string,
    directory: DirectoryStore,
    transportMode: MeshTransportMode = 'https',
  ) {
    this.transportConfiguration = transportConfiguration;
    this.transportMode = transportMode;
    this.localDaemon = new MeshDaemon(socketPath, ipcToken, directory);
    const directoryHandler = directoryRpcHandler(directory);
    const handler: MeshRpcHandler = async (request, peerFingerprint, emit) => {
      if (request.type === 'directory.sync') return directoryHandler(request, peerFingerprint);
      if (this.additionalHandler !== undefined) return this.additionalHandler(request, peerFingerprint, emit);
      throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported peer RPC type');
    };
    this.rpcServer = transportMode === 'https' ? createMeshRpcServer(transportConfiguration, handler) : undefined;
    this.sessionServer = transportMode === 'session-listener'
      ? createMeshRpcSessionServer(transportConfiguration, handler, (session) => this.acceptPeerSession(session))
      : undefined;
    const listener = this.rpcServer ?? this.sessionServer;
    listener?.on('close', () => { if (!this.stopped) this.scheduleRelisten(); });
  }

  private scheduleRelisten(): void {
    if (this.stopped || this.relistenTimer !== undefined) return;
    this.relistenTimer = setTimeout(() => {
      this.relistenTimer = undefined;
      const server = this.rpcServer ?? this.sessionServer;
      if (this.stopped || server === undefined || server.listening) return;
      if (!hasConfiguredLocalAddress(this.transportConfiguration)) { this.scheduleRelisten(); return; }
      const onError = (): void => { server.off('listening', onListening); this.scheduleRelisten(); };
      const onListening = (): void => { server.off('error', onError); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.transportConfiguration.port, this.transportConfiguration.localAddress);
    }, 1_000);
  }

  public setAdditionalHandler(handler: MeshRpcHandler | undefined): void {
    this.additionalHandler = handler;
  }

  public call(type: string, payload: unknown): Promise<unknown> {
    if (this.transportMode === 'https') return requestMeshRpc(this.transportConfiguration, type, payload);
    if (this.peerSession !== undefined) return this.peerSession.call(type, payload);
    if (this.peerReady === undefined) throw new MeshProtocolError('UNAVAILABLE', 'Peer session is not connected', true);
    return this.peerReady.then((session) => session.call(type, payload));
  }

  public callStream(type: string, payload: unknown, onChunk: (chunk: string) => void): Promise<unknown> {
    if (this.transportMode === 'https') {
      return requestMeshRpc(this.transportConfiguration, type, payload).then((result) => { onChunk(JSON.stringify(result)); return result; });
    }
    if (this.peerSession !== undefined) return this.peerSession.callStream(type, payload, onChunk);
    if (this.peerReady === undefined) throw new MeshProtocolError('UNAVAILABLE', 'Peer session is not connected', true);
    return this.peerReady.then((session) => session.callStream(type, payload, onChunk));
  }

  public async start(): Promise<void> {
    this.stopped = false;
    await this.localDaemon.start();
    if (this.transportMode === 'https' || this.transportMode === 'session-listener') {
      const server = this.rpcServer ?? this.sessionServer;
      if (server === undefined) throw new MeshProtocolError('INTERNAL_ERROR', 'Peer server is not configured');
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => { server.off('listening', onListening); reject(error); };
        const onListening = (): void => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.transportConfiguration.port, this.transportConfiguration.localAddress);
      });
      if (this.transportMode === 'session-listener') {
        this.preparePeerWaiter();
      }
      return;
    }
    await this.connectOutbound();
  }

  private preparePeerWaiter(): void {
    this.peerReady = new Promise<MeshRpcSession>((resolve) => { this.resolvePeer = resolve; });
  }

  private async connectOutbound(): Promise<void> {
    const connection = connectMeshRpcSession(this.transportConfiguration, (request, peerFingerprint, emit) => {
      if (request.type === 'directory.sync') throw new MeshProtocolError('INVALID_REQUEST', 'Outbound peer cannot receive directory sync');
      if (this.additionalHandler !== undefined) return this.additionalHandler(request, peerFingerprint, emit);
      throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported peer RPC type');
    });
    this.peerReady = connection;
    try {
      const session = await connection;
      if (this.stopped) { session.close(); return; }
      this.peerSession = session;
      session.onClose(() => {
        if (this.peerSession !== session) return;
        this.peerSession = undefined;
        this.peerReady = undefined;
        this.scheduleReconnect();
      });
    } catch (error) {
      if (this.peerReady === connection) this.peerReady = undefined;
      throw error;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectOutbound().catch(() => this.scheduleReconnect());
    }, 1_000);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.relistenTimer !== undefined) clearTimeout(this.relistenTimer);
    this.relistenTimer = undefined;
    this.peerSession?.close();
    this.peerSession = undefined;
    this.peerReady = undefined;
    this.resolvePeer = undefined;
    await new Promise<void>((resolve, reject) => {
      const server = this.rpcServer ?? this.sessionServer;
      if (server === undefined || !server.listening) { resolve(); return; }
      server.close((error) => error ? reject(error) : resolve());
    });
    await this.localDaemon.stop();
  }

  private acceptPeerSession(session: MeshRpcSession): void {
    if (this.peerSession !== undefined) {
      session.close(new Error('A peer session is already active'));
      return;
    }
    this.peerSession = session;
    this.resolvePeer?.(session);
    this.resolvePeer = undefined;
    session.onClose(() => {
      if (this.peerSession !== session) return;
      this.peerSession = undefined;
      if (this.transportMode === 'session-listener' && !this.stopped) this.preparePeerWaiter();
    });
  }
}
