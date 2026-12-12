import { createPublicKey } from 'node:crypto';
import { isNonPublicIPv4Address } from '../phase0/network.ts';
import { canonicalJson } from './canonical.ts';
import type { DeviceIdentity, TrustedDevice } from './identity.ts';
import { signValue, verifyValue } from './identity.ts';
import { MeshProtocolError, requireProtocol } from './protocol.ts';

export type MeshEndpoint = {
  readonly address: string;
  readonly port: number;
};

export type SignedEndpointRecord = {
  readonly v: 1;
  readonly username: string;
  readonly deviceId: string;
  readonly publicKeyPem: string;
  readonly endpoints: readonly MeshEndpoint[];
  readonly sequence: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly signature: string;
};

const maxRecordLifetimeMs = 15 * 60 * 1000;
const clockSkewMs = 2 * 60 * 1000;
const maxEndpoints = 16;

function recordClaims(record: SignedEndpointRecord): Omit<SignedEndpointRecord, 'signature'> {
  const { signature: _signature, ...claims } = record;
  return claims;
}

function validateEndpoints(endpoints: readonly MeshEndpoint[]): void {
  requireProtocol(endpoints.length > 0 && endpoints.length <= maxEndpoints,
    'RECORD_REJECTED', 'Endpoint count is outside the allowed limit');
  const seen = new Set<string>();
  for (const endpoint of endpoints) {
    requireProtocol(isNonPublicIPv4Address(endpoint.address), 'ENDPOINT_POLICY_REJECTED',
      'Endpoint must be a private, shared, link-local, or loopback IPv4 address');
    requireProtocol(Number.isInteger(endpoint.port) && endpoint.port >= 1024 && endpoint.port <= 65535,
      'ENDPOINT_POLICY_REJECTED', 'Endpoint port is invalid');
    const key = `${endpoint.address}:${endpoint.port}`;
    requireProtocol(!seen.has(key), 'RECORD_REJECTED', 'Duplicate endpoint');
    seen.add(key);
  }
}

function validateRecordShape(record: SignedEndpointRecord, now: number): void {
  requireProtocol(record.v === 1, 'RECORD_REJECTED', 'Unsupported endpoint record version');
  requireProtocol(typeof record.username === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(record.username),
    'RECORD_REJECTED', 'Endpoint record username is invalid');
  requireProtocol(typeof record.deviceId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.deviceId),
    'RECORD_REJECTED', 'Endpoint record device ID is invalid');
  requireProtocol(typeof record.sequence === 'number' && Number.isSafeInteger(record.sequence) && record.sequence > 0,
    'RECORD_REJECTED', 'Endpoint record sequence is invalid');
  const issuedAt = Date.parse(record.issuedAt);
  const expiresAt = Date.parse(record.expiresAt);
  requireProtocol(Number.isFinite(issuedAt) && Number.isFinite(expiresAt) && expiresAt > issuedAt,
    'RECORD_REJECTED', 'Endpoint record timestamps are invalid');
  requireProtocol(expiresAt - issuedAt <= maxRecordLifetimeMs, 'RECORD_REJECTED', 'Endpoint record lifetime is too long');
  requireProtocol(issuedAt <= now + clockSkewMs, 'RECORD_REJECTED', 'Endpoint record is issued in the future');
  requireProtocol(expiresAt > now, 'RECORD_EXPIRED', 'Endpoint record has expired');
  requireProtocol(typeof record.signature === 'string' && record.signature.length > 0,
    'RECORD_REJECTED', 'Endpoint record signature is missing');
  validateEndpoints(record.endpoints);
  try { createPublicKey(record.publicKeyPem); } catch {
    throw new MeshProtocolError('RECORD_REJECTED', 'Endpoint record public key is invalid');
  }
}

export function createSignedEndpointRecord(
  identity: DeviceIdentity,
  endpoints: readonly MeshEndpoint[],
  sequence: number,
  issuedAt = new Date().toISOString(),
  expiresAt = new Date(Date.parse(issuedAt) + maxRecordLifetimeMs).toISOString(),
): SignedEndpointRecord {
  const recordWithoutSignature: Omit<SignedEndpointRecord, 'signature'> = {
    v: 1,
    username: identity.username,
    deviceId: identity.deviceId,
    publicKeyPem: identity.publicKeyPem,
    endpoints: [...endpoints].sort((left, right) => `${left.address}:${left.port}`.localeCompare(`${right.address}:${right.port}`)),
    sequence,
    issuedAt,
    expiresAt,
  };
  validateRecordShape({ ...recordWithoutSignature, signature: 'placeholder' }, Date.parse(issuedAt));
  return { ...recordWithoutSignature, signature: signValue(recordWithoutSignature, identity.privateKeyPem) };
}

export function verifyEndpointRecord(
  record: SignedEndpointRecord,
  trustedDevices: ReadonlyMap<string, TrustedDevice>,
  now = Date.now(),
): TrustedDevice {
  validateRecordShape(record, now);
  const trusted = trustedDevices.get(record.deviceId);
  requireProtocol(trusted !== undefined, 'IDENTITY_REJECTED', 'Endpoint record device is not enrolled');
  if (trusted === undefined) throw new MeshProtocolError('IDENTITY_REJECTED', 'Endpoint record device is not enrolled');
  requireProtocol(trusted.username === record.username && trusted.publicKeyPem === record.publicKeyPem,
    'IDENTITY_REJECTED', 'Endpoint record identity binding is invalid');
  requireProtocol(trusted.revokedAt === undefined || Date.parse(trusted.revokedAt) > now,
    'DEVICE_REVOKED', 'Endpoint record device is revoked');
  requireProtocol(verifyValue(recordClaims(record), record.signature, trusted.publicKeyPem),
    'IDENTITY_REJECTED', 'Endpoint record signature is invalid');
  return trusted;
}

export function endpointRecordDigest(record: SignedEndpointRecord): string {
  return canonicalJson(recordClaims(record));
}
