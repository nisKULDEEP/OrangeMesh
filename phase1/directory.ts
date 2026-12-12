import type { TrustedDevice } from './identity.ts';
import { verifyEndpointRecord } from './records.ts';
import { endpointRecordDigest } from './records.ts';
import type { SignedEndpointRecord } from './records.ts';
import { MeshProtocolError } from './protocol.ts';

export type DirectoryPeerState = { readonly deviceId: string; readonly sequence: number };
export type DirectoryMergeResult = 'accepted' | 'duplicate' | 'stale' | 'conflict';

const maxPageSize = 100;

export class DirectoryStore {
  private readonly records = new Map<string, SignedEndpointRecord>();
  private readonly highestSequences = new Map<string, number>();
  private readonly conflicts = new Set<string>();
  private readonly trustedDevices: Map<string, TrustedDevice>;

  public constructor(trustedDevices: Map<string, TrustedDevice>) {
    this.trustedDevices = trustedDevices;
  }

  public enroll(device: TrustedDevice): void {
    this.trustedDevices.set(device.deviceId, device);
  }

  public revoke(deviceId: string, revokedAt = new Date().toISOString()): void {
    const device = this.trustedDevices.get(deviceId);
    if (device !== undefined) this.trustedDevices.set(deviceId, { ...device, revokedAt });
    this.records.delete(deviceId);
  }

  public merge(record: SignedEndpointRecord, now = Date.now()): DirectoryMergeResult {
    verifyEndpointRecord(record, this.trustedDevices, now);
    const previousSequence = this.highestSequences.get(record.deviceId);
    const previous = this.records.get(record.deviceId);
    if (this.conflicts.has(record.deviceId)) {
      throw new MeshProtocolError('RECORD_CONFLICT', 'Device record is suppressed after a sequence conflict');
    }
    if (previousSequence !== undefined && record.sequence < previousSequence) {
      throw new MeshProtocolError('RECORD_STALE', 'Endpoint record sequence is stale');
    }
    if (previousSequence === record.sequence) {
      if (previous !== undefined && endpointRecordDigest(previous) === endpointRecordDigest(record)) return 'duplicate';
      this.records.delete(record.deviceId);
      this.conflicts.add(record.deviceId);
      throw new MeshProtocolError('RECORD_CONFLICT', 'Equal sequence has different record bytes');
    }
    this.highestSequences.set(record.deviceId, record.sequence);
    this.records.set(record.deviceId, record);
    return 'accepted';
  }

  public mergeMany(records: readonly SignedEndpointRecord[], now = Date.now()): number {
    let accepted = 0;
    for (const record of records) if (this.merge(record, now) === 'accepted') accepted++;
    return accepted;
  }

  public lookup(username: string, now = Date.now()): SignedEndpointRecord[] {
    this.removeExpired(now);
    return [...this.records.values()].filter((record) => record.username === username);
  }

  public list(cursor = 0, limit = 50, now = Date.now()): { records: SignedEndpointRecord[]; nextCursor?: number } {
    this.removeExpired(now);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPageSize) {
      throw new MeshProtocolError('LIMIT_EXCEEDED', 'Directory page limits are invalid');
    }
    const all = [...this.records.values()].sort((left, right) => left.username.localeCompare(right.username) || left.deviceId.localeCompare(right.deviceId));
    const page = all.slice(cursor, cursor + limit);
    const next = cursor + page.length < all.length ? cursor + page.length : undefined;
    return next === undefined ? { records: page } : { records: page, nextCursor: next };
  }

  public sync(known: readonly DirectoryPeerState[], limit = 50, now = Date.now()): { records: SignedEndpointRecord[] } {
    this.removeExpired(now);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxPageSize) {
      throw new MeshProtocolError('LIMIT_EXCEEDED', 'Directory sync limit is invalid');
    }
    const knownSequences = new Map(known.map((entry) => [entry.deviceId, entry.sequence]));
    const records = [...this.records.values()]
      .filter((record) => record.sequence > (knownSequences.get(record.deviceId) ?? 0))
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId))
      .slice(0, limit);
    return { records };
  }

  private removeExpired(now: number): void {
    for (const [deviceId, record] of this.records) {
      if (Date.parse(record.expiresAt) <= now) this.records.delete(deviceId);
    }
  }
}
