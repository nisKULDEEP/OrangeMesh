import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { BlockList, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDeviceIdentity, createEnrollment, verifyEnrollment } from './identity.ts';
import { DirectoryStore } from './directory.ts';
import { createSignedEndpointRecord } from './records.ts';
import { MeshProtocolError } from './protocol.ts';
import { MeshDaemon } from './daemon.ts';
import { createLocalDaemonToken, requestLocalDaemon } from './ipc.ts';
import { createMeshRpcSessionServer, connectMeshRpcSession } from './session.ts';
import { acceptPairInvitation, createJoinRequest, createPairInvitationFile } from '../onboarding.ts';
import { MeshNodeDaemon } from './node.ts';
import { areTransportModesCompatible, createPairInvitation, parsePairRecord, verifyPairInvitation } from './pairing.ts';
import type { ProbeConfiguration } from '../network/network.ts';

function createSessionCertificate(directory: string, name: string, ip = '127.0.0.1'): { certificate: Buffer; privateKey: Buffer; fingerprint: string } {
  const keyPath = join(directory, `${name}.key`);
  const certificatePath = join(directory, `${name}.pem`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '1',
    '-subj', `/CN=${name}`, '-addext', `subjectAltName=IP:${ip}`,
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth,clientAuth',
    '-keyout', keyPath, '-out', certificatePath,
  ], { stdio: 'ignore' });
  const certificate = readFileSync(certificatePath);
  return { certificate, privateKey: readFileSync(keyPath), fingerprint: new X509Certificate(certificate).fingerprint256 };
}

function sessionConfiguration(
  local: ReturnType<typeof createSessionCertificate>,
  peer: ReturnType<typeof createSessionCertificate>,
  port: number,
): ProbeConfiguration {
  const approvedAddresses = new BlockList();
  approvedAddresses.addAddress('127.0.0.1');
  return {
    localAddress: '127.0.0.1', peerAddress: '127.0.0.1', port, allowedPeerAddresses: ['127.0.0.1'],
    approvedAddresses,
    localCertificate: local.certificate, localPrivateKey: local.privateKey,
    peerCertificate: peer.certificate, peerFingerprint: peer.fingerprint,
  };
}

test('enrollment binds a username and device key to a trusted issuer', () => {
  const issuer = createDeviceIdentity('issuer');
  const device = createDeviceIdentity('alice');
  const enrollment = createEnrollment(device, issuer.privateKeyPem);
  const trusted = verifyEnrollment(enrollment, issuer.publicKeyPem);
  assert.deepEqual(trusted, {
    username: 'alice', deviceId: device.deviceId, publicKeyPem: device.publicKeyPem,
    issuedAt: enrollment.issuedAt, expiresAt: enrollment.expiresAt,
  });
  assert.throws(() => verifyEnrollment({ ...enrollment, username: 'mallory' }, issuer.publicKeyPem), /signature is invalid/);
  assert.throws(() => verifyEnrollment(enrollment, createDeviceIdentity('other').publicKeyPem), /signature is invalid/);
});

test('directory accepts signed records and rejects stale, conflicting, forged, expired, and revoked records', () => {
  const issuer = createDeviceIdentity('issuer');
  const alice = createDeviceIdentity('alice');
  const trusted = verifyEnrollment(createEnrollment(alice, issuer.privateKeyPem), issuer.publicKeyPem);
  const directory = new DirectoryStore(new Map([[trusted.deviceId, trusted]]));
  const first = createSignedEndpointRecord(alice, [{ address: '127.0.0.1', port: 43137 }], 1);
  assert.equal(directory.merge(first), 'accepted');
  assert.equal(directory.merge(first), 'duplicate');
  const conflicting = createSignedEndpointRecord(alice, [{ address: '127.0.0.1', port: 43138 }], 1);
  assert.throws(() => directory.merge(conflicting), (error: unknown) => error instanceof MeshProtocolError && error.code === 'RECORD_CONFLICT');
  assert.throws(() => directory.merge(createSignedEndpointRecord(alice, [{ address: '127.0.0.1', port: 43137 }], 2)), /suppressed/);
  assert.throws(() => directory.merge({ ...first, username: 'mallory' }), /identity binding/);

  const bob = createDeviceIdentity('bob');
  const bobTrusted = verifyEnrollment(createEnrollment(bob, issuer.privateKeyPem), issuer.publicKeyPem);
  directory.enroll(bobTrusted);
  const issuedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const expired = createSignedEndpointRecord(bob, [{ address: '127.0.0.1', port: 43137 }], 1, issuedAt, new Date(Date.now() - 10 * 60 * 1000).toISOString());
  assert.throws(() => directory.merge(expired), (error: unknown) => error instanceof MeshProtocolError && error.code === 'RECORD_EXPIRED');
  directory.revoke(bob.deviceId);
  const revoked = createSignedEndpointRecord(bob, [{ address: '127.0.0.1', port: 43137 }], 2);
  assert.throws(() => directory.merge(revoked), (error: unknown) => error instanceof MeshProtocolError && error.code === 'DEVICE_REVOKED');
});

test('directory sync is bounded and returns only newer records', () => {
  const issuer = createDeviceIdentity('issuer');
  const devices = ['alice', 'bob', 'carol'].map((username) => createDeviceIdentity(username));
  const trusted = devices.map((device) => verifyEnrollment(createEnrollment(device, issuer.privateKeyPem), issuer.publicKeyPem));
  const directory = new DirectoryStore(new Map(trusted.map((device) => [device.deviceId, device])));
  for (const [index, device] of devices.entries()) directory.merge(createSignedEndpointRecord(device, [{ address: '127.0.0.1', port: 43137 + index }], 1));
  const firstDevice = devices[0];
  assert.ok(firstDevice);
  assert.equal(directory.lookup('alice').length, 1);
  assert.equal(directory.sync([], 2).records.length, 2);
  assert.equal(directory.sync([{ deviceId: firstDevice.deviceId, sequence: 1 }], 10).records.length, 2);
  assert.throws(() => directory.list(0, 101), /limits are invalid/);
});

test('local daemon authorizes the configured user token and rejects another token', async (t) => {
  const directoryPath = mkdtempSync(join(tmpdir(), 'orangemesh-ipc-'));
  t.after(() => rmSync(directoryPath, { recursive: true, force: true }));
  const token = createLocalDaemonToken();
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\orangemesh-${token}` : join(directoryPath, 'mesh.sock');
  const daemon = new MeshDaemon(socketPath, token, new DirectoryStore(new Map()));
  await daemon.start();
  t.after(() => daemon.stop());
  const result = await requestLocalDaemon(socketPath, token, 'directory.list', { limit: 10 });
  assert.deepEqual(result, { records: [] });
  await assert.rejects(requestLocalDaemon(socketPath, 'wrong-token', 'directory.list', { limit: 10 }), /unauthorized or invalid|Local daemon/);
});

test('outbound TLS session supports authenticated requests in both directions', async (t) => {
  const directoryPath = mkdtempSync(join(tmpdir(), 'orangemesh-session-'));
  t.after(() => rmSync(directoryPath, { recursive: true, force: true }));
  const serverIdentity = createSessionCertificate(directoryPath, 'session-server');
  const clientIdentity = createSessionCertificate(directoryPath, 'session-client');
  const serverConfiguration = sessionConfiguration(serverIdentity, clientIdentity, 43137);
  let serverSessionResolve: ((value: Awaited<ReturnType<typeof connectMeshRpcSession>>) => void) | undefined;
  const serverSession = new Promise<Awaited<ReturnType<typeof connectMeshRpcSession>>>((resolve) => { serverSessionResolve = resolve; });
  const server = createMeshRpcSessionServer(serverConfiguration, async (request) => {
    if (request.type === 'echo') return request.payload;
    throw new Error('unexpected server request');
  }, (session) => serverSessionResolve?.(session));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const clientConfiguration = sessionConfiguration(clientIdentity, serverIdentity, (address as AddressInfo).port);
  const client = await connectMeshRpcSession(clientConfiguration, async (request) => {
    if (request.type === 'reverse') return request.payload;
    throw new Error('unexpected client request');
  });
  const accepted = await serverSession;
  assert.deepEqual(await client.call('echo', { direction: 'client-to-server' }), { direction: 'client-to-server' });
  assert.deepEqual(await accepted.call('reverse', { direction: 'server-to-client' }), { direction: 'server-to-client' });

  const streamingServer = createMeshRpcSessionServer(serverConfiguration, async (request, _fingerprint, emit) => {
    if (request.type !== 'stream') throw new Error('unexpected streaming request');
    emit?.('first');
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    emit?.('second');
    return { complete: true };
  }, (session) => serverSessionResolve?.(session));
  streamingServer.listen(0, '127.0.0.1');
  await once(streamingServer, 'listening');
  const streamingAddress = streamingServer.address();
  assert.ok(streamingAddress !== null && typeof streamingAddress !== 'string');
  const streamingClient = await connectMeshRpcSession({ ...clientConfiguration, port: (streamingAddress as AddressInfo).port }, async () => undefined);
  const chunks: string[] = [];
  assert.deepEqual(await streamingClient.callStream('stream', { deadlineAt: new Date(Date.now() + 5_000).toISOString() }, (chunk) => chunks.push(chunk)), { complete: true });
  assert.deepEqual(chunks, ['first', 'second']);
  streamingClient.close();
  await new Promise<void>((resolve, reject) => streamingServer.close((error) => error ? reject(error) : resolve()));
  client.close();
  accepted.close();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});


test('routed private invitations require matching fingerprint, IP SAN, port and compatible modes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-pair-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const alice = createDeviceIdentity('alice'); const bob = createDeviceIdentity('bob');
  const certA = createSessionCertificate(directory, 'alice', '10.20.1.2');
  const certB = createSessionCertificate(directory, 'bob', '10.30.2.3');
  const request = (identity: typeof alice, cert: typeof certA, ip: string, mode: 'outbound' | 'session-listener' | 'https') => ({ v: 1 as const, kind: 'orangemesh.join-request' as const, username: identity.username, deviceId: identity.deviceId, publicKeyPem: identity.publicKeyPem, localCertificatePem: cert.certificate.toString(), localFingerprint: cert.fingerprint, localAddress: ip, port: 43137, transportMode: mode });
  const a = createPairInvitation(alice, request(alice, certA, '10.20.1.2', 'session-listener'));
  const b = createPairInvitation(bob, request(bob, certB, '10.30.2.3', 'outbound'));
  assert.equal(parsePairRecord({ v: 1, kind: 'orangemesh.pair', local: a, peer: b }).peer.localAddress, '10.30.2.3');
  const changedIp = createPairInvitation(bob, request(bob, certB, '10.30.2.4', 'outbound'));
  assert.throws(() => verifyPairInvitation(changedIp), /IP SAN/);
  const badFingerprint = createPairInvitation(bob, { ...request(bob, certB, '10.30.2.3', 'outbound'), localFingerprint: '00:'.repeat(31) + '00' });
  assert.throws(() => verifyPairInvitation(badFingerprint), /fingerprint/);
  const publicIp = createPairInvitation(bob, request(bob, certB, '8.8.8.8', 'outbound'));
  assert.throws(() => verifyPairInvitation(publicIp), /private or local/);
  assert.equal(areTransportModesCompatible('https', 'https'), true);
  assert.equal(areTransportModesCompatible('outbound', 'session-listener'), true);
  assert.equal(areTransportModesCompatible('session-listener', 'outbound'), true);
  assert.equal(areTransportModesCompatible('outbound', 'outbound'), false);
  assert.equal(areTransportModesCompatible('session-listener', 'session-listener'), false);
  assert.equal(areTransportModesCompatible('https', 'outbound'), false);
  assert.throws(() => parsePairRecord({ v: 1, kind: 'orangemesh.pair', local: a, peer: createPairInvitation(bob, request(bob, certB, '10.30.2.3', 'session-listener')) }), /transport modes/);
});

test('outbound peer reconnects after listener disconnect and restart', { timeout: 12000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-reconnect-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const address = probe.address(); assert.ok(address !== null && typeof address !== 'string');
  const port = address.port; await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const serverCert = createSessionCertificate(directory, 'server'); const clientCert = createSessionCertificate(directory, 'client');
  const localSocket = (name: string) => process.platform === 'win32' ? `\\\\.\\pipe\\orangemesh-${name}-${port}` : join(directory, `${name}.sock`);
  const listener = new MeshNodeDaemon(sessionConfiguration(serverCert, clientCert, port), localSocket('server'), 'token', new DirectoryStore(new Map()), 'session-listener');
  const client = new MeshNodeDaemon(sessionConfiguration(clientCert, serverCert, port), localSocket('client'), 'token', new DirectoryStore(new Map()), 'outbound');
  listener.setAdditionalHandler(async (request) => request.payload);
  try {
    await listener.start(); await client.start();
    assert.deepEqual(await client.call('echo', { n: 1 }), { n: 1 });
    await listener.stop();
    await listener.start();
    const deadline = Date.now() + 8000; let recovered = false;
    while (Date.now() < deadline && !recovered) {
      try { recovered = JSON.stringify(await Promise.race([client.call('echo', { n: 2 }), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 500))])) === '{"n":2}'; }
      catch { await new Promise((resolve) => setTimeout(resolve, 200)); }
    }
    assert.equal(recovered, true, 'peer did not reconnect after listener returned');
  } finally { await client.stop(); await listener.stop(); }
});


test('pairwise onboarding option 3 exchanges routed private endpoints and signed invitations', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-routed-pair-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const a = join(directory, 'alice'); const b = join(directory, 'bob');
  const answer = (values: string[]) => async (): Promise<string> => { const next = values.shift(); assert.notEqual(next, undefined); return next as string; };
  await createJoinRequest(answer(['alice', '3', '10.20.1.2', '43137', 'session-listener']), a);
  await createJoinRequest(answer(['bob', '3', '172.20.8.9', '43137', 'outbound']), b);
  createPairInvitationFile(a); createPairInvitationFile(b);
  const invitationA = verifyPairInvitation(JSON.parse(readFileSync(join(a, 'pair-invite.json'), 'utf8')));
  const invitationB = verifyPairInvitation(JSON.parse(readFileSync(join(b, 'pair-invite.json'), 'utf8')));
  await acceptPairInvitation(join(b, 'pair-invite.json'), a, answer([invitationB.localFingerprint]));
  await acceptPairInvitation(join(a, 'pair-invite.json'), b, answer([invitationA.localFingerprint]));
  const configA = JSON.parse(readFileSync(join(a, 'transport.json'), 'utf8')) as { localAddress: string; peerAddress: string; port: number };
  const configB = JSON.parse(readFileSync(join(b, 'transport.json'), 'utf8')) as { localAddress: string; peerAddress: string; port: number };
  assert.deepEqual([configA.localAddress, configA.peerAddress, configA.port], ['10.20.1.2', '172.20.8.9', 43137]);
  assert.deepEqual([configB.localAddress, configB.peerAddress, configB.port], ['172.20.8.9', '10.20.1.2', 43137]);
});
