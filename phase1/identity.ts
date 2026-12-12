import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalJson } from './canonical.ts';
import { MeshProtocolError, requireProtocol } from './protocol.ts';

export type DeviceIdentity = {
  readonly username: string;
  readonly deviceId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
};

export type EnrollmentClaims = {
  readonly v: 1;
  readonly username: string;
  readonly deviceId: string;
  readonly publicKeyPem: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
};

export type SignedEnrollment = EnrollmentClaims & { readonly signature: string };

export type TrustedDevice = {
  readonly username: string;
  readonly deviceId: string;
  readonly publicKeyPem: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
};

const usernamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxEnrollmentLifetimeMs = 366 * 24 * 60 * 60 * 1000;

function assertIdentityFields(username: string, deviceId: string): void {
  requireProtocol(usernamePattern.test(username), 'IDENTITY_REJECTED', 'Invalid verified username');
  requireProtocol(uuidPattern.test(deviceId), 'IDENTITY_REJECTED', 'Invalid device ID');
}

function keyPairPem(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function signCanonical(value: unknown, privateKeyPem: string): string {
  return sign(null, Buffer.from(canonicalJson(value), 'utf8'), createPrivateKey(privateKeyPem)).toString('base64');
}

function verifyCanonical(value: unknown, signature: string, publicKeyPem: string): boolean {
  try {
    return verify(null, Buffer.from(canonicalJson(value), 'utf8'), createPublicKey(publicKeyPem), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

function parseTime(value: string, fieldName: string): number {
  const time = Date.parse(value);
  requireProtocol(Number.isFinite(time), 'IDENTITY_REJECTED', `Invalid ${fieldName}`);
  return time;
}

export function parseSignedEnrollment(value: unknown): SignedEnrollment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Enrollment must be an object');
  }
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || typeof record.username !== 'string' || typeof record.deviceId !== 'string' ||
      typeof record.publicKeyPem !== 'string' || typeof record.issuedAt !== 'string' ||
      typeof record.expiresAt !== 'string' || typeof record.signature !== 'string') {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Enrollment fields are invalid');
  }
  return {
    v: 1,
    username: record.username,
    deviceId: record.deviceId,
    publicKeyPem: record.publicKeyPem,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    signature: record.signature,
  };
}

export function createDeviceIdentity(username: string, deviceId = randomUUID()): DeviceIdentity {
  assertIdentityFields(username, deviceId);
  const keys = keyPairPem();
  return { username, deviceId, ...keys };
}

export function createIssuerKeyPair(privateKeyPath: string, publicKeyPath: string): void {
  const keys = keyPairPem();
  mkdirSync(dirname(privateKeyPath), { recursive: true, mode: 0o700 });
  writeFileSync(privateKeyPath, keys.privateKeyPem, { flag: 'wx', mode: 0o600 });
  writeFileSync(publicKeyPath, keys.publicKeyPem, { flag: 'wx', mode: 0o644 });
}

export function writeDeviceIdentity(path: string, identity: DeviceIdentity): void {
  assertIdentityFields(identity.username, identity.deviceId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(identity, undefined, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export function loadDeviceIdentity(path: string): DeviceIdentity {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: unknown) {
    throw new MeshProtocolError('IDENTITY_REJECTED', `Unable to read device identity: ${String(error)}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Device identity must be an object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.username !== 'string' || typeof record.deviceId !== 'string' ||
      typeof record.privateKeyPem !== 'string' || typeof record.publicKeyPem !== 'string') {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Device identity fields are invalid');
  }
  const username = record.username;
  const deviceId = record.deviceId;
  const privateKeyPem = record.privateKeyPem;
  const publicKeyPem = record.publicKeyPem;
  assertIdentityFields(username, deviceId);
  try {
    const expectedPublicKey = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
    requireProtocol(expectedPublicKey === publicKeyPem, 'IDENTITY_REJECTED', 'Device identity key pair does not match');
  } catch {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Device identity key material is invalid');
  }
  return { username, deviceId, privateKeyPem, publicKeyPem };
}

export function createEnrollment(
  identity: DeviceIdentity,
  issuerPrivateKeyPem: string,
  issuedAt = new Date().toISOString(),
  expiresAt = new Date(Date.parse(issuedAt) + maxEnrollmentLifetimeMs).toISOString(),
): SignedEnrollment {
  assertIdentityFields(identity.username, identity.deviceId);
  const claims: EnrollmentClaims = {
    v: 1, username: identity.username, deviceId: identity.deviceId,
    publicKeyPem: identity.publicKeyPem, issuedAt, expiresAt,
  };
  return { ...claims, signature: signCanonical(claims, issuerPrivateKeyPem) };
}

export function createEnrollmentForPublicKey(
  username: string,
  deviceId: string,
  publicKeyPem: string,
  issuerPrivateKeyPem: string,
  issuedAt = new Date().toISOString(),
  expiresAt = new Date(Date.parse(issuedAt) + maxEnrollmentLifetimeMs).toISOString(),
): SignedEnrollment {
  assertIdentityFields(username, deviceId);
  try { createPublicKey(publicKeyPem); } catch { throw new MeshProtocolError('IDENTITY_REJECTED', 'Device public key is invalid'); }
  const claims: EnrollmentClaims = {
    v: 1, username, deviceId, publicKeyPem, issuedAt, expiresAt,
  };
  return { ...claims, signature: signCanonical(claims, issuerPrivateKeyPem) };
}

export function verifyEnrollment(
  enrollment: SignedEnrollment,
  issuerPublicKeyPem: string,
  now = Date.now(),
): TrustedDevice {
  parseSignedEnrollment(enrollment);
  assertIdentityFields(enrollment.username, enrollment.deviceId);
  const issuedAt = parseTime(enrollment.issuedAt, 'enrollment issuedAt');
  const expiresAt = parseTime(enrollment.expiresAt, 'enrollment expiresAt');
  requireProtocol(expiresAt > issuedAt && expiresAt - issuedAt <= maxEnrollmentLifetimeMs,
    'IDENTITY_REJECTED', 'Enrollment lifetime is invalid');
  requireProtocol(now >= issuedAt && now <= expiresAt, 'IDENTITY_REJECTED', 'Enrollment is not currently valid');
  const { signature, ...claims } = enrollment;
  requireProtocol(typeof signature === 'string' && verifyCanonical(claims, signature, issuerPublicKeyPem),
    'IDENTITY_REJECTED', 'Enrollment signature is invalid');
  try { createPublicKey(enrollment.publicKeyPem); } catch {
    throw new MeshProtocolError('IDENTITY_REJECTED', 'Enrollment public key is invalid');
  }
  return {
    username: enrollment.username,
    deviceId: enrollment.deviceId,
    publicKeyPem: enrollment.publicKeyPem,
    issuedAt: enrollment.issuedAt,
    expiresAt: enrollment.expiresAt,
  };
}

export function signValue(value: unknown, privateKeyPem: string): string {
  return signCanonical(value, privateKeyPem);
}

export function verifyValue(value: unknown, signature: string, publicKeyPem: string): boolean {
  return verifyCanonical(value, signature, publicKeyPem);
}
