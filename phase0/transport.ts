import { createServer, request } from 'node:https';
import type { Server } from 'node:https';
import type { Socket } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { ConnectionOptions, PeerCertificate, TLSSocket } from 'node:tls';
import { requireConfiguredLocalAddress, hasConfiguredLocalAddress, isApprovedPeerAddress } from './network.ts';
import type { Phase0ProbeConfiguration } from './network.ts';

const probePath = '/phase0/health';
const probeBody = '{"protocol":"orangemesh-phase0","ok":true}';
const timeoutMs = 5_000;

function createPeerTlsOptions(
  configuration: Phase0ProbeConfiguration,
): Pick<ConnectionOptions, 'cert' | 'key' | 'ca' | 'minVersion' | 'rejectUnauthorized'> {
  return {
    cert: configuration.localCertificate,
    key: configuration.localPrivateKey,
    ca: configuration.peerCertificate,
    minVersion: 'TLSv1.3',
    rejectUnauthorized: true,
  };
}

export function createPhase0ProbeServer(configuration: Phase0ProbeConfiguration): Server {
  requireConfiguredLocalAddress(configuration);
  const sockets = new Set<Socket>();
  const server = createServer({
    ...createPeerTlsOptions(configuration),
    requestCert: true,
    handshakeTimeout: timeoutMs,
    headersTimeout: timeoutMs,
    requestTimeout: timeoutMs,
    connectionsCheckingInterval: 1_000,
  }, (healthRequest, healthResponse) => {
    if (!hasConfiguredLocalAddress(configuration)) {
      healthRequest.socket.destroy();
      return;
    }
    if (healthRequest.method !== 'GET' || healthRequest.url !== probePath ||
        healthRequest.headers['transfer-encoding'] !== undefined ||
        (healthRequest.headers['content-length'] ?? '0') !== '0') {
      healthResponse.writeHead(404, { connection: 'close' }).end();
      return;
    }
    healthResponse.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(probeBody),
      connection: 'close',
    }).end(probeBody);
  });
  server.maxConnections = 8;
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
    if (!socket.authorized ||
        socket.getPeerCertificate().fingerprint256 !== configuration.peerFingerprint) {
      socket.destroy();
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

export async function requestPeerHealth(configuration: Phase0ProbeConfiguration): Promise<void> {
  requireConfiguredLocalAddress(configuration);
  await new Promise<void>((resolve, reject) => {
    const healthRequest = request({
      ...createPeerTlsOptions(configuration),
      agent: false,
      hostname: configuration.peerAddress,
      localAddress: configuration.localAddress,
      port: configuration.port,
      method: 'GET',
      path: probePath,
      signal: AbortSignal.timeout(timeoutMs),
      checkServerIdentity(hostname: string, certificate: PeerCertificate): Error | undefined {
        return checkServerIdentity(hostname, certificate) ??
          (certificate.fingerprint256 === configuration.peerFingerprint
            ? undefined : new Error('Peer certificate fingerprint mismatch'));
      },
    }, (healthResponse) => {
      healthResponse.on('error', reject);
      if (healthResponse.statusCode !== 200 || healthResponse.headers['content-type'] !== 'application/json') {
        healthRequest.destroy(new Error('Unexpected probe response'));
        return;
      }
      let body = '';
      healthResponse.setEncoding('utf8');
      healthResponse.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > probeBody.length) healthRequest.destroy(new Error('Probe response too large'));
      });
      healthResponse.on('end', () => {
        if (body !== probeBody || !hasConfiguredLocalAddress(configuration)) {
          reject(new Error('Unexpected probe response or configured local address unavailable'));
          return;
        }
        resolve();
      });
    });
    healthRequest.on('error', reject);
    healthRequest.end();
  });
}
