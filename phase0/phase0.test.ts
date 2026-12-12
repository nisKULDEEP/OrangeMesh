import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initializePhase0Configuration } from './initialize.ts';
import {
  hasConfiguredLocalAddress,
  isApprovedPeerAddress,
  loadPhase0ProbeConfiguration,
  validatePhase0NetworkSettings,
} from './network.ts';
import type { Phase0ProbeConfiguration } from './network.ts';
import { createPhase0ProbeServer, requestPeerHealth } from './transport.ts';

const loopback = '127.0.0.1';
const wrongPin = '00:'.repeat(31) + '00';

function answerSetupQuestions(answers: readonly string[]): (question: string) => Promise<string> {
  const remainingAnswers = answers.values();
  return async (question: string): Promise<string> => {
    const answer = remainingAnswers.next();
    assert.ok(!answer.done, `Unexpected question: ${question}`);
    return answer.value;
  };
}

test('initializes with a machine name, normalizes the allowlist, and preserves existing config', async (testContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-init-'));
  testContext.after(() => rmSync(directory, { recursive: true }));
  const configurationPath = join(directory, 'mesh', 'config.json');
  const inputs = ['', '10.44.0.1', '10.45.0.2', '10.45.0.2, 10.45.0.3', ''];
  await initializePhase0Configuration(configurationPath, answerSetupQuestions(inputs), 'machine-01');
  const originalContents = readFileSync(configurationPath, 'utf8');
  const savedConfiguration: unknown = JSON.parse(originalContents);
  assert.deepEqual(savedConfiguration, {
    agentName: 'machine-01',
    localAddress: '10.44.0.1',
    peerAddress: '10.45.0.2',
    port: 43137,
    allowedPeerAddresses: ['10.45.0.2', '10.45.0.3'],
    certFile: 'local.pem',
    keyFile: 'local.key',
    peerCertFile: 'peer.pem',
    peerFingerprintFile: 'peer.sha256',
  });
  await assert.rejects(
    initializePhase0Configuration(configurationPath, answerSetupQuestions(inputs), 'machine-02'),
    { code: 'EEXIST' },
  );
  assert.equal(readFileSync(configurationPath, 'utf8'), originalContents);
  assert.throws(() => loadPhase0ProbeConfiguration(configurationPath), { code: 'ENOENT' });
  writeFileSync(join(directory, 'mesh', 'peer.sha256'), 'unverified');
  assert.throws(() => loadPhase0ProbeConfiguration(configurationPath), /verified peer SHA-256/);
});

test('rejects invalid onboarding input without writing configuration', async (testContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-init-'));
  testContext.after(() => rmSync(directory, { recursive: true }));
  const configurationPath = join(directory, 'mesh', 'config.json');
  await assert.rejects(
    initializePhase0Configuration(configurationPath, answerSetupQuestions(['invalid name']), 'machine-01'),
    /Enter a name/,
  );
  const inputs = ['agent-01', '10.44.0.1', '10.45.0.2', '*', ''];
  await assert.rejects(
    initializePhase0Configuration(configurationPath, answerSetupQuestions(inputs), 'machine-01'),
    /wildcards and broad CIDRs/,
  );
  assert.equal(existsSync(configurationPath), false);
});

test('rejects configuration outside the approved subnet before opening credentials', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-config-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify({
    localAddress: '10.44.0.1',
    peerAddress: '10.45.0.2',
    allowedPeerAddresses: ['10.45.0.2/24'],
  }));
  assert.throws(() => loadPhase0ProbeConfiguration(file), /wildcards and broad CIDRs/);
});

test('rejects public addresses and wildcard endpoint policy', () => {
  assert.throws(() => validatePhase0NetworkSettings({
    localAddress: '8.8.8.8',
    peerAddress: '10.45.0.2',
    allowedPeerAddresses: ['10.45.0.2'],
    port: 43137,
  }), /private or local IPv4/);
  assert.throws(() => validatePhase0NetworkSettings({
    localAddress: '10.44.0.1',
    peerAddress: '10.45.0.2',
    allowedPeerAddresses: ['*'],
    port: 43137,
  }), /wildcards and broad CIDRs/);
});

type TestCertificate = { certificate: Buffer; privateKey: Buffer; fingerprint: string };

function generateTestCertificate(directory: string, name: string, certificateAddress: string): TestCertificate {
  const keyFile = join(directory, `${name}.key`);
  const certFile = join(directory, `${name}.pem`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-days', '1', '-subj', `/CN=${name}`,
    '-addext', `subjectAltName=IP:${certificateAddress}`,
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'extendedKeyUsage=serverAuth,clientAuth',
    '-keyout', keyFile, '-out', certFile,
  ]);
  const certificate = readFileSync(certFile);
  return { certificate, privateKey: readFileSync(keyFile), fingerprint: new X509Certificate(certificate).fingerprint256 };
}

test('loopback mTLS requires both pinned certificates and the server IP SAN', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-tls-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const clientIdentity = generateTestCertificate(directory, 'phase0-a', loopback);
  const serverIdentity = generateTestCertificate(directory, 'phase0-b', loopback);
  const mismatchedIpIdentity = generateTestCertificate(directory, 'phase0-b-bad-san', '127.0.0.2');
  const approvedAddresses = new BlockList();
  approvedAddresses.addAddress(loopback);
  const common = {
    localAddress: loopback, peerAddress: loopback, port: 0,
    allowedPeerAddresses: [loopback], approvedAddresses,
  };
  const serverConfig: Phase0ProbeConfiguration = {
    ...common, localCertificate: serverIdentity.certificate, localPrivateKey: serverIdentity.privateKey,
    peerCertificate: clientIdentity.certificate, peerFingerprint: clientIdentity.fingerprint,
  };
  const clientConfig: Phase0ProbeConfiguration = {
    ...common, localCertificate: clientIdentity.certificate, localPrivateKey: clientIdentity.privateKey,
    peerCertificate: serverIdentity.certificate, peerFingerprint: serverIdentity.fingerprint,
  };

  async function start(configuration: Phase0ProbeConfiguration): Promise<number> {
    const server = createPhase0ProbeServer(configuration);
    server.listen(0, loopback);
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return address.port;
  }

  assert.equal(hasConfiguredLocalAddress(clientConfig, {}), false);
  assert.equal(isApprovedPeerAddress(clientConfig, '127.0.0.2'), false);
  const disconnected = { ...clientConfig, localAddress: '127.0.0.2' };
  assert.throws(() => createPhase0ProbeServer(disconnected), /local address is not present/);
  await assert.rejects(requestPeerHealth(disconnected), /local address is not present/);
  const port = await start(serverConfig);
  await requestPeerHealth({ ...clientConfig, port });
  await assert.rejects(requestPeerHealth({ ...clientConfig, port, peerFingerprint: wrongPin }), /fingerprint mismatch/);
  await assert.rejects(requestPeerHealth({
    ...clientConfig, port, localCertificate: mismatchedIpIdentity.certificate,
    localPrivateKey: mismatchedIpIdentity.privateKey,
  }));

  const wrongClientPinPort = await start({ ...serverConfig, peerFingerprint: wrongPin });
  await assert.rejects(requestPeerHealth({ ...clientConfig, port: wrongClientPinPort }));

  const badSanPort = await start({
    ...serverConfig, localCertificate: mismatchedIpIdentity.certificate,
    localPrivateKey: mismatchedIpIdentity.privateKey,
  });
  await assert.rejects(requestPeerHealth({
    ...clientConfig, port: badSanPort, peerCertificate: mismatchedIpIdentity.certificate,
    peerFingerprint: mismatchedIpIdentity.fingerprint,
  }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});
