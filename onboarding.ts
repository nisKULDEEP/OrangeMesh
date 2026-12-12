import { execFileSync } from 'node:child_process';
import { createPublicKey, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isNonPublicIPv4Address, validatePhase0NetworkSettings } from './phase0/network.ts';
import { createDeviceIdentity, createEnrollmentForPublicKey, loadDeviceIdentity, parseSignedEnrollment, verifyEnrollment, writeDeviceIdentity } from './phase1/identity.ts';
import type { DeviceIdentity, SignedEnrollment } from './phase1/identity.ts';
import type { MeshTransportMode } from './phase1/node.ts';
import { createPairInvitation, verifyPairInvitation } from './phase1/pairing.ts';
import type { PairInvitation, PairRecord } from './phase1/pairing.ts';

const defaultDirectory = join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.orangemesh');
const usernamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const fingerprintPattern = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

export type JoinRequest = {
  readonly v: 1;
  readonly kind: 'orangemesh.join-request';
  readonly username: string;
  readonly deviceId: string;
  readonly publicKeyPem: string;
  readonly localCertificatePem: string;
  readonly localFingerprint: string;
  readonly localAddress: string;
  readonly port: number;
  readonly transportMode: MeshTransportMode;
};

export type JoinBundle = {
  readonly v: 1;
  readonly kind: 'orangemesh.join-bundle';
  readonly local: {
    readonly username: string;
    readonly deviceId: string;
    readonly enrollment: SignedEnrollment;
    readonly localCertificatePem: string;
    readonly localFingerprint: string;
    readonly localAddress: string;
  };
  readonly peer: {
    readonly username: string;
    readonly deviceId: string;
    readonly enrollment: SignedEnrollment;
    readonly address: string;
    readonly certificatePem: string;
    readonly fingerprint: string;
  };
  readonly issuerPublicKeyPem: string;
  readonly port: number;
  readonly transportMode: MeshTransportMode;
};

type Ask = (question: string) => Promise<string>;

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} must be a non-empty string`);
  // Preserve PEM and other signed material exactly as received. Validation
  // may inspect trimmed text, but normalization here changes certificate
  // bytes and breaks the local invitation/certificate binding.
  return value;
}

function transportMode(value: unknown): MeshTransportMode {
  if (value !== 'https' && value !== 'outbound' && value !== 'session-listener') throw new Error('transportMode must be https, outbound, or session-listener');
  return value;
}

function parseJoinRequest(value: unknown): JoinRequest {
  const record = object(value, 'join request');
  const username = text(record.username, 'username');
  const deviceId = text(record.deviceId, 'deviceId');
  const publicKeyPem = text(record.publicKeyPem, 'publicKeyPem');
  const localCertificatePem = text(record.localCertificatePem, 'localCertificatePem');
  const localFingerprint = text(record.localFingerprint, 'localFingerprint').toUpperCase();
  const localAddress = text(record.localAddress, 'localAddress');
  if (record.v !== 1 || record.kind !== 'orangemesh.join-request' || !usernamePattern.test(username) || !fingerprintPattern.test(localFingerprint)) {
    throw new Error('join request has an invalid version, username, or certificate fingerprint');
  }
  if (typeof record.port !== 'number' || !Number.isInteger(record.port)) throw new Error('join request port is invalid');
  if (!isNonPublicIPv4Address(localAddress)) throw new Error('localAddress must be a private or local IPv4 address');
  if (record.port < 1024 || record.port > 65535) throw new Error('join request port must be between 1024 and 65535');
  try { new X509Certificate(localCertificatePem); } catch { throw new Error('join request certificate is invalid'); }
  try { createPublicKey(publicKeyPem); } catch { throw new Error('join request device public key is invalid'); }
  return { v: 1, kind: 'orangemesh.join-request', username, deviceId, publicKeyPem, localCertificatePem, localFingerprint, localAddress, port: record.port, transportMode: transportMode(record.transportMode) };
}

function parseJoinBundle(value: unknown): JoinBundle {
  const record = object(value, 'join bundle');
  if (record.v !== 1 || record.kind !== 'orangemesh.join-bundle') throw new Error('Unsupported join bundle version');
  const localRecord = object(record.local, 'local bundle');
  const peerRecord = object(record.peer, 'peer bundle');
  const localEnrollment = parseSignedEnrollment(localRecord.enrollment);
  const peerEnrollment = parseSignedEnrollment(peerRecord.enrollment);
  const localFingerprint = text(localRecord.localFingerprint, 'localFingerprint').toUpperCase();
  const peerFingerprint = text(peerRecord.fingerprint, 'peer fingerprint').toUpperCase();
  if (!fingerprintPattern.test(localFingerprint) || !fingerprintPattern.test(peerFingerprint)) throw new Error('join bundle certificate fingerprint is invalid');
  const localCertificatePem = text(localRecord.localCertificatePem, 'localCertificatePem');
  const peerCertificatePem = text(peerRecord.certificatePem, 'peer certificatePem');
  if (new X509Certificate(localCertificatePem).fingerprint256 !== localFingerprint || new X509Certificate(peerCertificatePem).fingerprint256 !== peerFingerprint) {
    throw new Error('join bundle certificate fingerprint does not match certificate bytes');
  }
  const localUsername = text(localRecord.username, 'local username');
  const localDeviceId = text(localRecord.deviceId, 'local deviceId');
  const peerUsername = text(peerRecord.username, 'peer username');
  const peerDeviceId = text(peerRecord.deviceId, 'peer deviceId');
  if (localEnrollment.username !== localUsername || localEnrollment.deviceId !== localDeviceId ||
      peerEnrollment.username !== peerUsername || peerEnrollment.deviceId !== peerDeviceId) throw new Error('join bundle enrollment bindings are inconsistent');
  const issuerPublicKeyPem = text(record.issuerPublicKeyPem, 'issuerPublicKeyPem');
  verifyEnrollment(localEnrollment, issuerPublicKeyPem);
  verifyEnrollment(peerEnrollment, issuerPublicKeyPem);
  if (typeof record.port !== 'number' || !Number.isInteger(record.port)) throw new Error('join bundle port is invalid');
  const { networkSettings } = validatePhase0NetworkSettings({ localAddress: text(localRecord.localAddress, 'localAddress'), peerAddress: text(peerRecord.address, 'peer address'), allowedPeerAddresses: [text(peerRecord.address, 'peer address')], port: record.port });
  return {
    v: 1,
    kind: 'orangemesh.join-bundle',
    local: { username: localUsername, deviceId: localDeviceId, enrollment: localEnrollment, localCertificatePem, localFingerprint, localAddress: networkSettings.localAddress },
    peer: { username: peerUsername, deviceId: peerDeviceId, enrollment: peerEnrollment, address: networkSettings.peerAddress, certificatePem: peerCertificatePem, fingerprint: peerFingerprint },
    issuerPublicKeyPem,
    port: networkSettings.port,
    transportMode: transportMode(record.transportMode),
  };
}

function writeNew(path: string, contents: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { flag: 'wx', mode });
}

function runOpenSslCertificate(directory: string, commonName: string, address: string): { certificatePem: string; privateKeyPem: string; fingerprint: string } {
  const keyPath = join(directory, 'local.key');
  const certificatePath = join(directory, 'local.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '365',
      '-subj', `/CN=${commonName}`, '-addext', `subjectAltName=IP:${address}`,
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth,clientAuth',
      '-keyout', keyPath, '-out', certificatePath,
    ], { stdio: 'ignore' });
  } catch {
    throw new Error('Unable to create the local TLS certificate. Install OpenSSL 3 and make sure openssl is on PATH.');
  }
  const certificatePem = readFileSync(certificatePath, 'utf8');
  const privateKeyPem = readFileSync(keyPath, 'utf8');
  return { certificatePem, privateKeyPem, fingerprint: new X509Certificate(certificatePem).fingerprint256 };
}

async function askTransportMode(ask: Ask): Promise<MeshTransportMode> {
  const answer = (await ask('Transport mode [https] (https/outbound/session-listener): ')).trim();
  return transportMode(answer === '' ? 'https' : answer);
}

export async function createJoinRequest(ask: Ask, directory = defaultDirectory): Promise<void> {
  const username = (await ask(`Verified username [${hostname()}]: `)).trim() || hostname();
  if (!usernamePattern.test(username)) throw new Error('Username must be 1-64 letters, digits, periods, underscores or hyphens');
  const localAddress = await ask('This machine private/local IPv4 address: ');
  const portAnswer = (await ask('Peer TCP port [43137]: ')).trim();
  const port = portAnswer === '' ? 43137 : Number(portAnswer);
  const mode = await askTransportMode(ask);
  if (!isNonPublicIPv4Address(localAddress)) throw new Error('This machine address must be a private or local IPv4 address');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Enter a TCP port from 1024 to 65535');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(join(directory, 'identity.json')) || existsSync(join(directory, 'join-request.json'))) throw new Error(`OrangeMesh files already exist in ${directory}; use a new directory or finish the existing request`);
  const identity = createDeviceIdentity(username);
  writeDeviceIdentity(join(directory, 'identity.json'), identity);
  const certificate = runOpenSslCertificate(directory, `${username}-${identity.deviceId}`, localAddress);
  const request: JoinRequest = {
    v: 1, kind: 'orangemesh.join-request', username, deviceId: identity.deviceId, publicKeyPem: identity.publicKeyPem,
    localCertificatePem: certificate.certificatePem, localFingerprint: certificate.fingerprint,
    localAddress, port, transportMode: mode,
  };
  writeNew(join(directory, 'join-request.json'), JSON.stringify(request, undefined, 2) + '\n');
  console.log(`Created local identity ${identity.deviceId}`);
  console.log(`Private files kept locally: ${join(directory, 'identity.json')}, ${join(directory, 'local.key')}`);
  console.log(`Send only this public request to the OrangeMesh administrator: ${join(directory, 'join-request.json')}`);
  console.log(`Local TLS fingerprint: ${certificate.fingerprint}`);
}

function readRequest(path: string): JoinRequest {
  return parseJoinRequest(JSON.parse(readFileSync(path, 'utf8')));
}

export function createPairBundles(requestAPath: string, requestBPath: string, issuerKeyPath: string, issuerPublicKeyPath: string, outputDirectory: string): void {
  const requestA = readRequest(resolve(requestAPath));
  const requestB = readRequest(resolve(requestBPath));
  if (requestA.username === requestB.username || requestA.deviceId === requestB.deviceId) throw new Error('Pair requests must belong to two different devices');
  if (requestA.localAddress === requestB.localAddress) throw new Error('Pair requests must use two distinct local addresses');
  if (requestA.port !== requestB.port) throw new Error('Both pair requests must use the same TCP port');
  const compatibleModes = requestA.transportMode === requestB.transportMode ||
    (requestA.transportMode === 'outbound' && requestB.transportMode === 'session-listener') ||
    (requestA.transportMode === 'session-listener' && requestB.transportMode === 'outbound');
  if (!compatibleModes) throw new Error('Use https on both devices, or use outbound on one device and session-listener on the other');
  const issuerPrivateKeyPem = readFileSync(resolve(issuerKeyPath), 'utf8');
  const issuerPublicKeyPem = readFileSync(resolve(issuerPublicKeyPath), 'utf8');
  try {
    const derivedPublicKey = createPublicKey(issuerPrivateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
    if (derivedPublicKey !== issuerPublicKeyPem) throw new Error('issuer public key does not match issuer private key');
  } catch { throw new Error('issuer key files are invalid or do not match'); }
  const enrollmentA = createEnrollmentForPublicKey(requestA.username, requestA.deviceId, requestA.publicKeyPem, issuerPrivateKeyPem);
  const enrollmentB = createEnrollmentForPublicKey(requestB.username, requestB.deviceId, requestB.publicKeyPem, issuerPrivateKeyPem);
  const bundleA: JoinBundle = { v: 1, kind: 'orangemesh.join-bundle', local: { username: requestA.username, deviceId: requestA.deviceId, enrollment: enrollmentA, localCertificatePem: requestA.localCertificatePem, localFingerprint: requestA.localFingerprint, localAddress: requestA.localAddress }, peer: { username: requestB.username, deviceId: requestB.deviceId, enrollment: enrollmentB, address: requestB.localAddress, certificatePem: requestB.localCertificatePem, fingerprint: requestB.localFingerprint }, issuerPublicKeyPem, port: requestA.port, transportMode: requestA.transportMode };
  const bundleB: JoinBundle = { v: 1, kind: 'orangemesh.join-bundle', local: { username: requestB.username, deviceId: requestB.deviceId, enrollment: enrollmentB, localCertificatePem: requestB.localCertificatePem, localFingerprint: requestB.localFingerprint, localAddress: requestB.localAddress }, peer: { username: requestA.username, deviceId: requestA.deviceId, enrollment: enrollmentA, address: requestA.localAddress, certificatePem: requestA.localCertificatePem, fingerprint: requestA.localFingerprint }, issuerPublicKeyPem, port: requestA.port, transportMode: requestB.transportMode };
  mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
  writeNew(join(outputDirectory, `${requestA.username}.join.json`), JSON.stringify(bundleA, undefined, 2) + '\n');
  writeNew(join(outputDirectory, `${requestB.username}.join.json`), JSON.stringify(bundleB, undefined, 2) + '\n');
  console.log(`Created public join bundles in ${resolve(outputDirectory)}`);
}

function writeConfigurationFiles(directory: string, bundle: JoinBundle, identity: DeviceIdentity): void {
  const identityPath = join(directory, 'identity.json');
  const localCertificatePath = join(directory, 'local.pem');
  const localKeyPath = join(directory, 'local.key');
  if (!existsSync(identityPath) || !existsSync(localKeyPath)) throw new Error(`Local private identity files are missing from ${directory}; run orangemesh join request on this device first`);
  const storedIdentity = loadDeviceIdentity(identityPath);
  if (storedIdentity.username !== identity.username || storedIdentity.deviceId !== identity.deviceId || storedIdentity.publicKeyPem !== bundle.local.enrollment.publicKeyPem) throw new Error('The join bundle does not match this device identity');
  if (!existsSync(localCertificatePath)) writeNew(localCertificatePath, bundle.local.localCertificatePem);
  else if (readFileSync(localCertificatePath, 'utf8') !== bundle.local.localCertificatePem) throw new Error('The local TLS certificate does not match the join bundle');
  writeNew(join(directory, 'peer.pem'), bundle.peer.certificatePem);
  writeNew(join(directory, 'peer.sha256'), bundle.peer.fingerprint + '\n');
  writeNew(join(directory, 'issuer-public.pem'), bundle.issuerPublicKeyPem, 0o644);
  writeNew(join(directory, 'local.enrollment.json'), JSON.stringify(bundle.local.enrollment, undefined, 2) + '\n');
  writeNew(join(directory, 'peer.enrollment.json'), JSON.stringify(bundle.peer.enrollment, undefined, 2) + '\n');
  const transportPath = join(directory, 'transport.json');
  const daemonPath = join(directory, 'daemon.json');
  const transport = { agentName: bundle.local.username, localAddress: bundle.local.localAddress, peerAddress: bundle.peer.address, port: bundle.port, allowedPeerAddresses: [bundle.peer.address], certFile: 'local.pem', keyFile: 'local.key', peerCertFile: 'peer.pem', peerFingerprintFile: 'peer.sha256' };
  writeNew(transportPath, JSON.stringify(transport, undefined, 2) + '\n');
  const daemon = { transportConfig: 'transport.json', transportMode: bundle.transportMode, identityFile: 'identity.json', issuerPublicKeyFile: 'issuer-public.pem', enrollmentFiles: ['local.enrollment.json', 'peer.enrollment.json'], taskStoreFile: 'tasks.db', adapter: 'disabled', peerUsername: bundle.peer.username, peerDeviceId: bundle.peer.deviceId, repositories: [] };
  writeNew(daemonPath, JSON.stringify(daemon, undefined, 2) + '\n');
  console.log(`Configured OrangeMesh for ${bundle.local.username} -> ${bundle.peer.username}`);
  console.log(`Start the peer daemon with: orangemesh daemon ${daemonPath}`);
  console.log(`Register MCP with: orangemesh mcp ${daemonPath}`);
  console.log('No private key was imported. The local identity and local TLS key remain on this machine.');
}

export function applyJoinBundle(bundlePath: string, directory = defaultDirectory): void {
  const bundle = parseJoinBundle(JSON.parse(readFileSync(resolve(bundlePath), 'utf8')));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const identityPath = join(directory, 'identity.json');
  if (!existsSync(identityPath)) throw new Error(`No local identity found in ${directory}; run orangemesh join request first`);
  const identity = loadDeviceIdentity(identityPath);
  writeConfigurationFiles(directory, bundle, identity);
}

export function createPairInvitationFile(directory = defaultDirectory): void {
  const identity = loadDeviceIdentity(join(directory, 'identity.json'));
  const request = parseJoinRequest(JSON.parse(readFileSync(join(directory, 'join-request.json'), 'utf8')));
  const invitation = createPairInvitation(identity, request);
  writeNew(join(directory, 'pair-invite.json'), JSON.stringify(invitation, undefined, 2) + '\n');
  console.log(`Created signed pair invitation for ${invitation.username}`);
  console.log(`Send only this public file to the peer: ${join(directory, 'pair-invite.json')}`);
  console.log(`Peer fingerprint: ${invitation.localFingerprint}`);
}

function writePairwiseConfiguration(directory: string, local: PairInvitation, peer: PairInvitation): void {
  const identityPath = join(directory, 'identity.json');
  const identity = loadDeviceIdentity(identityPath);
  if (identity.username !== local.username || identity.deviceId !== local.deviceId || identity.publicKeyPem !== local.publicKeyPem) throw new Error('The local pair invitation does not match this device identity');
  const localCertificatePath = join(directory, 'local.pem');
  if (!existsSync(localCertificatePath)) writeNew(localCertificatePath, local.localCertificatePem);
  else if (readFileSync(localCertificatePath, 'utf8') !== local.localCertificatePem) throw new Error('The local TLS certificate does not match the pair invitation');
  const pairRecord: PairRecord = { v: 1, kind: 'orangemesh.pair', local, peer };
  writeNew(join(directory, 'peer.pem'), peer.localCertificatePem);
  writeNew(join(directory, 'peer.sha256'), peer.localFingerprint + '\n');
  writeNew(join(directory, 'pair.json'), JSON.stringify(pairRecord, undefined, 2) + '\n');
  const transport = { agentName: local.username, localAddress: local.localAddress, peerAddress: peer.localAddress, port: local.port, allowedPeerAddresses: [peer.localAddress], certFile: 'local.pem', keyFile: 'local.key', peerCertFile: 'peer.pem', peerFingerprintFile: 'peer.sha256' };
  writeNew(join(directory, 'transport.json'), JSON.stringify(transport, undefined, 2) + '\n');
  const daemon = { trustMode: 'pairwise', pairFile: 'pair.json', transportConfig: 'transport.json', transportMode: local.transportMode, identityFile: 'identity.json', taskStoreFile: 'tasks.db', adapter: 'disabled', peerUsername: peer.username, peerDeviceId: peer.deviceId, repositories: [] };
  writeNew(join(directory, 'daemon.json'), JSON.stringify(daemon, undefined, 2) + '\n');
  console.log(`Paired ${local.username} with ${peer.username}`);
  console.log(`Start with: orangemesh daemon ${join(directory, 'daemon.json')}`);
}

export async function acceptPairInvitation(peerInvitationPath: string, directory = defaultDirectory, ask: Ask): Promise<void> {
  const peer = verifyPairInvitation(JSON.parse(readFileSync(resolve(peerInvitationPath), 'utf8')));
  const identity = loadDeviceIdentity(join(directory, 'identity.json'));
  const request = parseJoinRequest(JSON.parse(readFileSync(join(directory, 'join-request.json'), 'utf8')));
  const local = createPairInvitation(identity, request);
  if (local.localAddress === peer.localAddress) throw new Error('The two devices have the same endpoint address');
  if (local.port !== peer.port) throw new Error('The two devices must use the same TCP port');
  const compatible = local.transportMode === peer.transportMode ||
    (local.transportMode === 'outbound' && peer.transportMode === 'session-listener') ||
    (local.transportMode === 'session-listener' && peer.transportMode === 'outbound');
  if (!compatible) throw new Error('Use https on both devices, or outbound on one and session-listener on the other');
  console.log(`Peer: ${peer.username} (${peer.deviceId})`);
  console.log(`Peer fingerprint: ${peer.localFingerprint}`);
  const confirmed = (await ask('Type the peer fingerprint exactly to approve this pairing: ')).replace(/\s+/g, '').toUpperCase();
  if (confirmed !== peer.localFingerprint.replace(/\s+/g, '').toUpperCase()) throw new Error('Peer fingerprint confirmation did not match');
  writePairwiseConfiguration(directory, local, peer);
}

export async function runJoinRequestInteractive(): Promise<void> {
  const readline = (await import('node:readline')).createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = readline[Symbol.asyncIterator]();
  try {
    await createJoinRequest(async (question) => {
      process.stdout.write(question);
      const answer = await iterator.next();
      if (answer.done) throw new Error('Setup ended before all answers were supplied');
      return answer.value;
    });
  } finally { readline.close(); }
}

export async function runPairAcceptInteractive(peerInvitationPath: string, directory = defaultDirectory): Promise<void> {
  const readline = (await import('node:readline')).createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = readline[Symbol.asyncIterator]();
  try {
    await acceptPairInvitation(peerInvitationPath, directory, async (question) => {
      process.stdout.write(question);
      const answer = await iterator.next();
      if (answer.done) throw new Error('Pairing ended before fingerprint confirmation');
      return answer.value;
    });
  } finally { readline.close(); }
}
