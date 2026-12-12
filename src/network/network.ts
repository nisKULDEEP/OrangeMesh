import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';

export type NetworkSettings = {
  localAddress: string;
  peerAddress: string;
  port: number;
  allowedPeerAddresses: readonly string[];
};

type ValidatedNetworkSettings = {
  networkSettings: NetworkSettings;
  approvedAddresses: BlockList;
};

export type ProbeConfiguration = NetworkSettings & {
  approvedAddresses: BlockList;
  localCertificate: Buffer;
  localPrivateKey: Buffer;
  peerCertificate: Buffer;
  peerFingerprint: string;
};

function isConfigurationObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && Boolean(value) && !Array.isArray(value);
}

function requireConfigurationString(value: unknown, settingName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Expected a non-empty string for ${settingName}`);
  }
  return value.trim();
}

const nonPublicAddresses = new BlockList();
nonPublicAddresses.addSubnet('10.0.0.0', 8);
nonPublicAddresses.addSubnet('100.64.0.0', 10);
nonPublicAddresses.addSubnet('127.0.0.0', 8);
nonPublicAddresses.addSubnet('169.254.0.0', 16);
nonPublicAddresses.addSubnet('172.16.0.0', 12);
nonPublicAddresses.addSubnet('192.168.0.0', 16);

export function isNonPublicIPv4Address(address: string): boolean {
  return isIPv4(address) && nonPublicAddresses.check(address);
}

export function validateNetworkSettings(input: Record<string, unknown>): ValidatedNetworkSettings {
  const localAddress = requireConfigurationString(input.localAddress, 'localAddress');
  const peerAddress = requireConfigurationString(input.peerAddress, 'peerAddress');
  const allowedPeerEntries: unknown = input.allowedPeerAddresses;
  const port = input.port;
  if (!isNonPublicIPv4Address(localAddress) || !isNonPublicIPv4Address(peerAddress) ||
      localAddress === peerAddress) {
    throw new Error('Expected two distinct private or local IPv4 addresses');
  }
  if (!Array.isArray(allowedPeerEntries) || allowedPeerEntries.length === 0) {
    throw new Error('Enter at least one allowed peer IPv4 address');
  }
  const approvedAddresses = new BlockList();
  const allowedPeerAddresses: string[] = [];
  const allowedPeerAddressEntries: readonly unknown[] = allowedPeerEntries;
  for (const allowedPeerEntry of allowedPeerAddressEntries) {
    const entry = requireConfigurationString(allowedPeerEntry, 'allowedPeerAddresses entry');
    const [address, prefix, ...extraParts] = entry.split('/');
    if (address === undefined || !isNonPublicIPv4Address(address) ||
        (prefix !== undefined && prefix !== '32') || extraParts.length > 0) {
      throw new Error('Expected an allowed private or local IPv4 address; wildcards and broad CIDRs are not supported');
    }
    if (!allowedPeerAddresses.includes(address)) {
      allowedPeerAddresses.push(address);
      approvedAddresses.addAddress(address);
    }
  }
  if (!approvedAddresses.check(peerAddress)) {
    throw new Error('The peer address must be explicitly present in allowedPeerAddresses');
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Expected an unprivileged TCP port from 1024 to 65535');
  }
  return { networkSettings: { localAddress, peerAddress, port, allowedPeerAddresses }, approvedAddresses };
}

export function loadProbeConfiguration(configurationPath: string): ProbeConfiguration {
  const configuration: unknown = JSON.parse(readFileSync(configurationPath, 'utf8'));
  if (!isConfigurationObject(configuration)) {
    throw new Error('Expected a JSON configuration object');
  }
  const { networkSettings, approvedAddresses } = validateNetworkSettings(configuration);
  const readCredential = (fileName: string): Buffer =>
    readFileSync(resolve(dirname(configurationPath), fileName));
  const readConfiguredFile = (settingName: string): Buffer =>
    readCredential(requireConfigurationString(configuration[settingName], settingName));

  const peerFingerprint = configuration.peerFingerprint === undefined
    ? readConfiguredFile('peerFingerprintFile').toString('utf8').trim().toUpperCase()
    : requireConfigurationString(configuration.peerFingerprint, 'peerFingerprint').toUpperCase();
  if (!/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(peerFingerprint)) {
    throw new Error('Expected the verified peer SHA-256 certificate fingerprint');
  }
  const localCertificate = readConfiguredFile('certFile');
  const localPrivateKey = readConfiguredFile('keyFile');
  const peerCertificate = readConfiguredFile('peerCertFile');
  const local = new X509Certificate(localCertificate);
  const peer = new X509Certificate(peerCertificate);
  if (local.checkIP(networkSettings.localAddress) === undefined || peer.checkIP(networkSettings.peerAddress) === undefined) {
    throw new Error('Configured IP does not match certificate IP SAN; obtain a new certificate and invitation for an address change');
  }
  if (peer.fingerprint256 !== peerFingerprint) throw new Error('Peer certificate fingerprint mismatch');
  return { ...networkSettings, approvedAddresses, peerFingerprint, localCertificate, localPrivateKey, peerCertificate };
}

export function hasConfiguredLocalAddress(
  settings: Pick<NetworkSettings, 'localAddress'>,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): boolean {
  return Object.values(interfaces).some((entries) => entries?.some(
    (entry) => entry.family === 'IPv4' && entry.address === settings.localAddress,
  ) ?? false);
}

export function requireConfiguredLocalAddress(
  settings: Pick<NetworkSettings, 'localAddress'>,
): void {
  if (!hasConfiguredLocalAddress(settings)) {
    throw new Error('Configured local address is not present on this machine');
  }
}

export function isApprovedPeerAddress(
  configuration: ProbeConfiguration,
  address: string | undefined,
): boolean {
  return address === configuration.peerAddress && configuration.approvedAddresses.check(address);
}
