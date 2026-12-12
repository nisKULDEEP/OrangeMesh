export type MeshErrorCode =
  | 'INVALID_REQUEST'
  | 'IDENTITY_REJECTED'
  | 'RECORD_REJECTED'
  | 'RECORD_EXPIRED'
  | 'RECORD_STALE'
  | 'RECORD_CONFLICT'
  | 'DEVICE_REVOKED'
  | 'ENDPOINT_POLICY_REJECTED'
  | 'LIMIT_EXCEEDED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'TOO_LARGE'
  | 'EXPIRED'
  | 'REVOKED'
  | 'STALE'
  | 'TASK_STATE'
  | 'DEADLINE_EXCEEDED'
  | 'REPOSITORY_DENIED'
  | 'ADAPTER_DISABLED'
  | 'DAEMON_RESTARTED'
  | 'UNAVAILABLE'
  | 'INTERNAL_ERROR';

export class MeshProtocolError extends Error {
  public readonly code: MeshErrorCode;
  public readonly retryable: boolean;

  public constructor(code: MeshErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'MeshProtocolError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function requireProtocol(condition: boolean, code: MeshErrorCode, message: string): void {
  if (!condition) throw new MeshProtocolError(code, message);
}
