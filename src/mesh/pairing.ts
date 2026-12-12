import { createPublicKey, X509Certificate } from 'node:crypto';
import { isNonPublicIPv4Address } from '../network/network.ts';
import type { JoinRequest } from '../onboarding.ts';
import { signValue, verifyValue } from './identity.ts';
import type { TrustedDevice, DeviceIdentity } from './identity.ts';
import { MeshProtocolError, requireProtocol } from './protocol.ts';

export type PairInvitation = {
  readonly v: 1;
  readonly kind: 'orangemesh.pair-invite';
  readonly username: string;
  readonly deviceId: string;
  readonly publicKeyPem: string;
  readonly localCertificatePem: string;
  readonly localFingerprint: string;
  readonly localAddress: string;
  readonly port: number;
  readonly transportMode: 'https' | 'outbound' | 'session-listener';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce: string;
  readonly signature: string;
};

export type PairRecord = {
  readonly v: 1;
  readonly kind: 'orangemesh.pair';
  readonly local: PairInvitation;
  readonly peer: PairInvitation;
};

const fingerprintPattern = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const usernamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const maxInvitationLifetimeMs = 15 * 60 * 1000;
const allowedClockSkewMs = 2 * 60 * 1000;

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new MeshProtocolError('IDENTITY_REJECTED', `${name} must be an object`);
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new MeshProtocolError('IDENTITY_REJECTED', `${name} must be a non-empty string`);
  // Signed invitation fields must be returned byte-for-byte. Trimming PEM
  // material here changes the signed claims and causes valid invitations to
  // fail verification.
  return value;
}

function parseTime(value: string, name: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new MeshProtocolError('IDENTITY_REJECTED', `${name} is invalid`);
  return parsed;
}

function validateInvitationShape(value: unknown): PairInvitation {
  const input = record(value, 'pair invitation');
  const username = stringValue(input.username, 'username');
  const deviceId = stringValue(input.deviceId, 'deviceId');
  const publicKeyPem = stringValue(input.publicKeyPem, 'publicKeyPem');
  const localCertificatePem = stringValue(input.localCertificatePem, 'localCertificatePem');
  const localFingerprint = stringValue(input.localFingerprint, 'localFingerprint').toUpperCase();
  const localAddress = stringValue(input.localAddress, 'localAddress');
  const issuedAt = stringValue(input.issuedAt, 'issuedAt');
  const expiresAt = stringValue(input.expiresAt, 'expiresAt');
  const nonce = stringValue(input.nonce, 'nonce');
  const signature = stringValue(input.signature, 'signature');
  if (input.v !== 1 || input.kind !== 'orangemesh.pair-invite' || !usernamePattern.test(username) || !uuidPattern.test(deviceId)) throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair invitation identity fields are invalid');
  if (!isNonPublicIPv4Address(localAddress)) throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Pair invitation endpoint must be private or local IPv4');
  if (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Pair invitation port is invalid');
  if (input.transportMode !== 'https' && input.transportMode !== 'outbound' && input.transportMode !== 'session-listener') throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Pair invitation transport mode is invalid');
  if (!fingerprintPattern.test(localFingerprint)) throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair invitation fingerprint is invalid');
  try { createPublicKey(publicKeyPem); } catch { throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair invitation public key is invalid'); }
  try {
    const certificate = new X509Certificate(localCertificatePem);
    if (certificate.fingerprint256 !== localFingerprint || certificate.checkIP(localAddress) === undefined) throw new Error('fingerprint or IP SAN mismatch');
  } catch { throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair invitation certificate is invalid or does not match its fingerprint or IP SAN'); }
  const issued = parseTime(issuedAt, 'issuedAt');
  const expires = parseTime(expiresAt, 'expiresAt');
  if (expires <= issued || expires - issued > maxInvitationLifetimeMs) throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair invitation lifetime is invalid');
  return { v: 1, kind: 'orangemesh.pair-invite', username, deviceId, publicKeyPem, localCertificatePem, localFingerprint, localAddress, port: input.port, transportMode: input.transportMode, issuedAt, expiresAt, nonce, signature };
}

function claims(invitation: PairInvitation): Omit<PairInvitation, 'signature'> {
  const { signature: _signature, ...unsigned } = invitation;
  return unsigned;
}

export function createPairInvitation(identity: DeviceIdentity, request: JoinRequest, issuedAt = new Date().toISOString(), expiresAt = new Date(Date.parse(issuedAt) + maxInvitationLifetimeMs).toISOString(), nonce = cryptoRandomUuid()): PairInvitation {
  if (identity.username !== request.username || identity.deviceId !== request.deviceId || identity.publicKeyPem.trim() !== request.publicKeyPem.trim()) throw new MeshProtocolError('IDENTITY_REJECTED', 'Join request does not match the local identity');
  const invitation: PairInvitation = {
    v: 1, kind: 'orangemesh.pair-invite', username: identity.username, deviceId: identity.deviceId,
    publicKeyPem: identity.publicKeyPem, localCertificatePem: request.localCertificatePem,
    localFingerprint: request.localFingerprint, localAddress: request.localAddress,
    port: request.port, transportMode: request.transportMode, issuedAt, expiresAt, nonce,
    signature: '',
  };
  const signature = signValue(claims(invitation), identity.privateKeyPem);
  return { ...invitation, signature };
}

function cryptoRandomUuid(): string {
  const value = globalThis.crypto?.randomUUID();
  if (value !== undefined) return value;
  throw new MeshProtocolError('INTERNAL_ERROR', 'Secure random UUID generation is unavailable');
}

export function verifyPairInvitation(value: unknown, now = Date.now(), enforceLifetime = true): PairInvitation {
  const invitation = validateInvitationShape(value);
  const issued = Date.parse(invitation.issuedAt);
  const expires = Date.parse(invitation.expiresAt);
  if (enforceLifetime) {
    requireProtocol(issued <= now + allowedClockSkewMs, 'IDENTITY_REJECTED', 'Pair invitation is issued in the future');
    requireProtocol(expires > now, 'IDENTITY_REJECTED', 'Pair invitation has expired');
  }
  requireProtocol(verifyValue(claims(invitation), invitation.signature, invitation.publicKeyPem), 'IDENTITY_REJECTED', 'Pair invitation signature is invalid');
  return invitation;
}

export function trustedDeviceFromPairInvitation(invitation: PairInvitation, now = Date.now(), enforceLifetime = true): TrustedDevice {
  const verified = verifyPairInvitation(invitation, now, enforceLifetime);
  return { username: verified.username, deviceId: verified.deviceId, publicKeyPem: verified.publicKeyPem, issuedAt: verified.issuedAt, expiresAt: verified.expiresAt };
}

export function areTransportModesCompatible(local: PairInvitation['transportMode'], peer: PairInvitation['transportMode']): boolean {
  return (local === 'https' && peer === 'https') ||
    (local === 'outbound' && peer === 'session-listener') ||
    (local === 'session-listener' && peer === 'outbound');
}

export function parsePairRecord(value: unknown, now = Date.now()): PairRecord {
  const input = record(value, 'pair record');
  if (input.v !== 1 || input.kind !== 'orangemesh.pair') throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair record version is invalid');
  const local = verifyPairInvitation(input.local, now, false);
  const peer = verifyPairInvitation(input.peer, now, false);
  if (local.deviceId === peer.deviceId || local.localAddress === peer.localAddress) throw new MeshProtocolError('IDENTITY_REJECTED', 'Pair record devices or endpoints are not distinct');
  if (local.port !== peer.port) throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Pair record ports do not match');
  if (!areTransportModesCompatible(local.transportMode, peer.transportMode)) throw new MeshProtocolError('ENDPOINT_POLICY_REJECTED', 'Pair record transport modes are incompatible');
  return { v: 1, kind: 'orangemesh.pair', local, peer };
}
