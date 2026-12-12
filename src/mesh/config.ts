import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { loadProbeConfiguration } from '../network/network.ts';
import type { ProbeConfiguration } from '../network/network.ts';
import { createDeviceIdentity, loadDeviceIdentity, parseSignedEnrollment, verifyEnrollment } from './identity.ts';
import type { DeviceIdentity, SignedEnrollment, TrustedDevice } from './identity.ts';
import { parsePairRecord, trustedDeviceFromPairInvitation } from './pairing.ts';
import { DirectoryStore } from './directory.ts';
import { createLocalDaemonToken } from './ipc.ts';
import { MeshProtocolError } from './protocol.ts';
import { MeshNodeDaemon } from './node.ts';
import type { MeshTransportMode } from './node.ts';

type Phase1ConfigFile = {
  readonly transportConfig: string;
  readonly identityFile: string;
  readonly trustMode?: 'issuer' | 'pairwise';
  readonly pairFile?: string;
  readonly issuerPublicKeyFile?: string;
  readonly enrollmentFiles?: readonly string[];
  readonly transportMode?: MeshTransportMode;
  readonly socketPath?: string;
  readonly ipcTokenFile?: string;
};

export type MeshDaemonRuntime = {
  readonly daemon: MeshNodeDaemon;
  readonly directory: DirectoryStore;
  readonly identity: DeviceIdentity;
  readonly transport: ProbeConfiguration;
  readonly socketPath: string;
  readonly ipcTokenFile: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new MeshProtocolError('INVALID_REQUEST', `${name} must be a non-empty string`);
  return value.trim();
}

function resolveConfiguredPath(basePath: string, value: string): string {
  return isAbsolute(value) || value.startsWith('\\\\.\\pipe\\') ? value : resolve(dirname(basePath), value);
}

function readConfig(path: string): Phase1ConfigFile {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch (error: unknown) {
    throw new MeshProtocolError('INVALID_REQUEST', `Unable to read daemon configuration: ${String(error)}`);
  }
  if (!isObject(value)) throw new MeshProtocolError('INVALID_REQUEST', 'Daemon configuration must be an object');
  const trustMode = value.trustMode === undefined ? (value.pairFile === undefined ? 'issuer' : 'pairwise') : value.trustMode;
  if (trustMode !== 'issuer' && trustMode !== 'pairwise') throw new MeshProtocolError('INVALID_REQUEST', 'trustMode is invalid');
  const enrollmentFiles = value.enrollmentFiles === undefined ? undefined : (() => {
    if (!Array.isArray(value.enrollmentFiles)) throw new MeshProtocolError('INVALID_REQUEST', 'enrollmentFiles must be an array');
    return value.enrollmentFiles.map((entry: unknown) => requiredString(entry, 'enrollmentFiles entry'));
  })();
  if (trustMode === 'issuer' && (value.issuerPublicKeyFile === undefined || enrollmentFiles === undefined)) throw new MeshProtocolError('IDENTITY_REJECTED', 'issuer trust mode requires issuerPublicKeyFile and enrollmentFiles');
  if (trustMode === 'pairwise' && value.pairFile === undefined) throw new MeshProtocolError('IDENTITY_REJECTED', 'pairwise trust mode requires pairFile');
  const transportMode = value.transportMode === undefined ? 'https' : value.transportMode;
  if (transportMode !== 'https' && transportMode !== 'outbound' && transportMode !== 'session-listener') {
    throw new MeshProtocolError('INVALID_REQUEST', 'transportMode is invalid');
  }
  return {
    transportConfig: requiredString(value.transportConfig, 'transportConfig'),
    identityFile: requiredString(value.identityFile, 'identityFile'),
    trustMode,
    ...(value.pairFile === undefined ? {} : { pairFile: requiredString(value.pairFile, 'pairFile') }),
    ...(value.issuerPublicKeyFile === undefined ? {} : { issuerPublicKeyFile: requiredString(value.issuerPublicKeyFile, 'issuerPublicKeyFile') }),
    ...(enrollmentFiles === undefined ? {} : { enrollmentFiles }),
    transportMode,
    ...(value.socketPath === undefined ? {} : { socketPath: requiredString(value.socketPath, 'socketPath') }),
    ...(value.ipcTokenFile === undefined ? {} : { ipcTokenFile: requiredString(value.ipcTokenFile, 'ipcTokenFile') }),
  };
}

function readOrCreateToken(path: string): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    const token = readFileSync(path, 'utf8').trim();
    if (token.length >= 32 && token.length <= 128) return token;
    throw new MeshProtocolError('UNAUTHORIZED', 'IPC token file is invalid');
  }
  const token = createLocalDaemonToken();
  writeFileSync(path, token + '\n', { flag: 'wx', mode: 0o600 });
  return token;
}

export function loadMeshDaemonRuntime(configurationPath: string): MeshDaemonRuntime {
  const file = readConfig(configurationPath);
  const transport: ProbeConfiguration = loadProbeConfiguration(resolveConfiguredPath(configurationPath, file.transportConfig));
  const identity = loadDeviceIdentity(resolveConfiguredPath(configurationPath, file.identityFile));
  const trustedDevices = new Map<string, TrustedDevice>();
  if (file.trustMode === 'pairwise') {
    const pairRecord = parsePairRecord(JSON.parse(readFileSync(resolveConfiguredPath(configurationPath, file.pairFile as string), 'utf8')));
    if (pairRecord.local.deviceId !== identity.deviceId || pairRecord.local.username !== identity.username || pairRecord.local.publicKeyPem.trim() !== identity.publicKeyPem.trim() ||
        pairRecord.local.localAddress !== transport.localAddress || pairRecord.peer.localAddress !== transport.peerAddress ||
        pairRecord.local.port !== transport.port || pairRecord.local.transportMode !== file.transportMode ||
        pairRecord.local.localFingerprint !== new X509Certificate(transport.localCertificate).fingerprint256 ||
        pairRecord.peer.localFingerprint !== transport.peerFingerprint) {
      throw new MeshProtocolError('IDENTITY_REJECTED', 'Pairing does not match the configured identity, endpoints, certificates, port, or transport mode');
    }
    const localTrusted = trustedDeviceFromPairInvitation(pairRecord.local, Date.now(), false);
    const peerTrusted = trustedDeviceFromPairInvitation(pairRecord.peer, Date.now(), false);
    trustedDevices.set(localTrusted.deviceId, localTrusted);
    trustedDevices.set(peerTrusted.deviceId, peerTrusted);
  } else {
    const issuerPublicKeyPem = readFileSync(resolveConfiguredPath(configurationPath, file.issuerPublicKeyFile as string), 'utf8');
    for (const enrollmentFile of file.enrollmentFiles as readonly string[]) {
      const enrollment: SignedEnrollment = parseSignedEnrollment(JSON.parse(readFileSync(resolveConfiguredPath(configurationPath, enrollmentFile), 'utf8')));
      const trusted = verifyEnrollment(enrollment, issuerPublicKeyPem);
      trustedDevices.set(trusted.deviceId, trusted);
    }
  }
  const trustedIdentity = trustedDevices.get(identity.deviceId);
  if (trustedIdentity === undefined || trustedIdentity.username !== identity.username || trustedIdentity.publicKeyPem !== identity.publicKeyPem) {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Local device is not present in the trusted enrollment bundle');
  }
  const socketPath = file.socketPath === undefined
    ? (process.platform === 'win32' ? `\\\\.\\pipe\\orangemesh-${identity.deviceId}` : join(homedir(), '.orangemesh', 'daemon.sock'))
    : resolveConfiguredPath(configurationPath, file.socketPath);
  const ipcTokenFile = file.ipcTokenFile === undefined
    ? join(homedir(), '.orangemesh', 'daemon.token')
    : resolveConfiguredPath(configurationPath, file.ipcTokenFile);
  const token = readOrCreateToken(ipcTokenFile);
  const directory = new DirectoryStore(trustedDevices);
  return { daemon: new MeshNodeDaemon(transport, socketPath, token, directory, file.transportMode ?? 'https'), directory, identity, transport, socketPath, ipcTokenFile };
}

export function createIdentityForUsername(username: string, outputPath: string): DeviceIdentity {
  const identity = createDeviceIdentity(username);
  mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
  writeFileSync(outputPath, JSON.stringify(identity, undefined, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return identity;
}
