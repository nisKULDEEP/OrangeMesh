import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { MeshProtocolError, requireProtocol } from '../phase1/protocol.ts';

export type TaskKind = 'question' | 'delegated_read';
export type TaskState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskActor {
  readonly username: string;
  readonly deviceId: string;
}

export interface TaskRequest {
  readonly taskId?: string;
  readonly kind: TaskKind;
  readonly repoAlias: string;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly idempotencyKey?: string;
}

export interface TaskReference {
  readonly path: string;
  readonly line?: number;
}

export interface TaskResult {
  readonly answer: string;
  readonly references: readonly TaskReference[];
}

export interface TaskRecord {
  readonly taskId: string;
  readonly requester: TaskActor;
  readonly kind: TaskKind;
  readonly repoAlias: string;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly state: TaskState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly result?: TaskResult;
  readonly errorCode?: string;
}

const MAX_PROMPT_LENGTH = 16_384;
const MAX_RESULT_LENGTH = 65_536;
const MAX_REFERENCE_PATH_LENGTH = 512;
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function now(): string {
  return new Date().toISOString();
}

function isTaskKind(value: unknown): value is TaskKind {
  return value === 'question' || value === 'delegated_read';
}

function isTaskState(value: unknown): value is TaskState {
  return value === 'queued' || value === 'running' || value === 'succeeded' || value === 'failed' || value === 'cancelled';
}

function requireString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new MeshProtocolError('INVALID_REQUEST', `${name} is invalid`);
  }
  return value;
}

function requireActor(actor: TaskActor): void {
  requireString(actor.username, 'username', 128);
  requireProtocol(ID_PATTERN.test(actor.deviceId), 'INVALID_REQUEST', 'deviceId is invalid');
}

function parseDeadline(value: string): string {
  const timestamp = Date.parse(value);
  requireProtocol(Number.isFinite(timestamp), 'INVALID_REQUEST', 'deadlineAt must be an ISO timestamp');
  const remaining = timestamp - Date.now();
  requireProtocol(remaining > 0, 'DEADLINE_EXCEEDED', 'deadlineAt is already expired');
  requireProtocol(remaining <= 30 * 60 * 1000, 'INVALID_REQUEST', 'deadlineAt exceeds the maximum task lifetime');
  return new Date(timestamp).toISOString();
}

export function validateTaskRequest(request: TaskRequest): void {
  if (request.taskId !== undefined) requireProtocol(ID_PATTERN.test(request.taskId), 'INVALID_REQUEST', 'taskId is invalid');
  requireProtocol(isTaskKind(request.kind), 'INVALID_REQUEST', 'kind is invalid');
  requireProtocol(ALIAS_PATTERN.test(request.repoAlias), 'INVALID_REQUEST', 'repoAlias is invalid');
  requireString(request.prompt, 'prompt', MAX_PROMPT_LENGTH);
  parseDeadline(request.deadlineAt);
  if (request.idempotencyKey !== undefined) requireProtocol(ID_PATTERN.test(request.idempotencyKey), 'INVALID_REQUEST', 'idempotencyKey is invalid');
}

export function taskDigest(request: TaskRequest): string {
  validateTaskRequest(request);
  return createHash('sha256').update(JSON.stringify({
    kind: request.kind,
    repoAlias: request.repoAlias,
    prompt: request.prompt,
    deadlineAt: new Date(Date.parse(request.deadlineAt)).toISOString(),
  })).digest('hex');
}

function parseResult(value: unknown): TaskResult | undefined {
  if (value === null || value === undefined) return undefined;
  requireProtocol(typeof value === 'object' && value !== null, 'INTERNAL_ERROR', 'stored task result is invalid');
  const record = value as Record<string, unknown>;
  if (typeof record.answer !== 'string' || record.answer.length > MAX_RESULT_LENGTH) throw new MeshProtocolError('INTERNAL_ERROR', 'stored task answer is invalid');
  if (!Array.isArray(record.references)) throw new MeshProtocolError('INTERNAL_ERROR', 'stored task references are invalid');
  const storedReferences: readonly unknown[] = record.references;
  const references: TaskReference[] = [];
  for (const item of storedReferences) {
    requireProtocol(typeof item === 'object' && item !== null, 'INTERNAL_ERROR', 'stored task reference is invalid');
    const reference = item as Record<string, unknown>;
    const path = requireString(reference.path, 'stored task reference path', MAX_REFERENCE_PATH_LENGTH);
    const line = reference.line;
    if (line !== undefined) requireProtocol(typeof line === 'number' && Number.isInteger(line) && line > 0, 'INTERNAL_ERROR', 'stored task reference line is invalid');
    if (line === undefined) references.push({ path });
    else if (typeof line === 'number') references.push({ path, line });
  }
  return { answer: record.answer, references };
}

function rowToRecord(row: Record<string, unknown>): TaskRecord {
  const taskId = requireString(row.task_id, 'stored task id', 128);
  const requesterUsername = requireString(row.requester_username, 'stored requester username', 128);
  const requesterDeviceId = requireString(row.requester_device_id, 'stored requester device id', 128);
  if (!isTaskKind(row.kind) || !isTaskState(row.state)) throw new MeshProtocolError('INTERNAL_ERROR', 'stored task state is invalid');
  const repoAlias = requireString(row.repo_alias, 'stored repository alias', 64);
  const prompt = requireString(row.prompt, 'stored task prompt', MAX_PROMPT_LENGTH);
  const deadlineAt = requireString(row.deadline_at, 'stored deadline', 64);
  const createdAt = requireString(row.created_at, 'stored creation time', 64);
  const updatedAt = requireString(row.updated_at, 'stored update time', 64);
  const result = row.result_json === null ? undefined : parseResult(JSON.parse(String(row.result_json)));
  const errorCode = row.error_code === null ? undefined : String(row.error_code);
  return {
    taskId,
    requester: { username: requesterUsername, deviceId: requesterDeviceId },
    kind: row.kind,
    repoAlias,
    prompt,
    deadlineAt,
    state: row.state,
    createdAt,
    updatedAt,
    ...(result === undefined ? {} : { result }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

export class TaskStore {
  private readonly database: DatabaseSync;

  public constructor(databasePath: string) {
    if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new DatabaseSync(databasePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM schema_version);
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        requester_username TEXT NOT NULL,
        requester_device_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        repo_alias TEXT NOT NULL,
        prompt TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        requester_device_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        digest TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        PRIMARY KEY (requester_device_id, idempotency_key)
      );
    `);
    const version = this.database.prepare('SELECT version FROM schema_version').get();
    requireProtocol(version !== undefined && version.version === 1, 'INTERNAL_ERROR', 'unsupported task store schema');
  }

  public close(): void {
    this.database.close();
  }

  public admit(actor: TaskActor, request: TaskRequest): TaskRecord {
    requireActor(actor);
    validateTaskRequest(request);
    const digest = taskDigest(request);
    const taskId = request.taskId ?? randomUUID();
    const createdAt = now();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      if (request.idempotencyKey !== undefined) {
        const existing = this.database.prepare('SELECT digest, task_id FROM idempotency WHERE requester_device_id = ? AND idempotency_key = ?').get(actor.deviceId, request.idempotencyKey);
        if (existing !== undefined) {
          requireProtocol(existing.digest === digest, 'CONFLICT', 'idempotency key was already used for a different task');
          const record = this.getOwned(actor, String(existing.task_id));
          this.database.exec('COMMIT');
          return record;
        }
      }
      const existingTask = this.database.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (existingTask !== undefined) {
        const record = rowToRecord(existingTask);
        requireProtocol(record.requester.deviceId === actor.deviceId && taskDigest({
          taskId: record.taskId,
          kind: record.kind,
          repoAlias: record.repoAlias,
          prompt: record.prompt,
          deadlineAt: record.deadlineAt,
        }) === digest, 'CONFLICT', 'taskId was already used for a different task');
        this.database.exec('COMMIT');
        return record;
      }
      this.database.prepare(`INSERT INTO tasks
        (task_id, requester_username, requester_device_id, kind, repo_alias, prompt, deadline_at, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(taskId, actor.username, actor.deviceId, request.kind, request.repoAlias, request.prompt, new Date(Date.parse(request.deadlineAt)).toISOString(), createdAt, createdAt);
      if (request.idempotencyKey !== undefined) {
        this.database.prepare('INSERT INTO idempotency (requester_device_id, idempotency_key, digest, task_id) VALUES (?, ?, ?, ?)').run(actor.deviceId, request.idempotencyKey, digest, taskId);
      }
      const record = this.getOwned(actor, taskId);
      this.database.exec('COMMIT');
      return record;
    } catch (error) {
      this.database.exec('ROLLBACK');
      if (error instanceof MeshProtocolError) throw error;
      throw new MeshProtocolError('CONFLICT', 'task admission conflicted with another request', true);
    }
  }

  public get(actor: TaskActor, taskId: string): TaskRecord {
    requireActor(actor);
    requireProtocol(ID_PATTERN.test(taskId), 'INVALID_REQUEST', 'taskId is invalid');
    return this.getOwned(actor, taskId);
  }

  public start(taskId: string): TaskRecord {
    const current = this.getAny(taskId);
    if (current.state !== 'queued') return current;
    if (Date.parse(current.deadlineAt) <= Date.now()) return this.fail(taskId, 'DEADLINE_EXCEEDED');
    this.database.prepare("UPDATE tasks SET state = 'running', updated_at = ? WHERE task_id = ? AND state = 'queued'").run(now(), taskId);
    return this.getAny(taskId);
  }

  public succeed(taskId: string, result: TaskResult): TaskRecord {
    const checked = parseResult(result);
    requireProtocol(checked !== undefined, 'INVALID_REQUEST', 'task result is required');
    this.database.prepare("UPDATE tasks SET state = 'succeeded', result_json = ?, error_code = NULL, updated_at = ? WHERE task_id = ? AND state = 'running'").run(JSON.stringify(checked), now(), taskId);
    return this.getAny(taskId);
  }

  public fail(taskId: string, errorCode: string): TaskRecord {
    requireProtocol(ID_PATTERN.test(errorCode), 'INVALID_REQUEST', 'errorCode is invalid');
    this.database.prepare("UPDATE tasks SET state = 'failed', error_code = ?, updated_at = ? WHERE task_id = ? AND state IN ('queued', 'running')").run(errorCode, now(), taskId);
    return this.getAny(taskId);
  }

  public cancel(actor: TaskActor, taskId: string): TaskRecord {
    const current = this.get(actor, taskId);
    if (current.state === 'queued' || current.state === 'running') {
      this.database.prepare("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE task_id = ? AND state IN ('queued', 'running')").run(now(), taskId);
    }
    return this.get(actor, taskId);
  }

  public recoverInterrupted(): number {
    const result = this.database.prepare("UPDATE tasks SET state = 'failed', error_code = 'DAEMON_RESTARTED', updated_at = ? WHERE state = 'running'").run(now());
    return Number(result.changes);
  }

  private getOwned(actor: TaskActor, taskId: string): TaskRecord {
    const record = this.getAnyOptional(taskId);
    if (record === undefined || record.requester.deviceId !== actor.deviceId) throw new MeshProtocolError('NOT_FOUND', 'task was not found');
    return record;
  }

  private getAny(taskId: string): TaskRecord {
    const record = this.getAnyOptional(taskId);
    if (record === undefined) throw new MeshProtocolError('NOT_FOUND', 'task was not found');
    return record;
  }

  private getAnyOptional(taskId: string): TaskRecord | undefined {
    const row = this.database.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    return row === undefined ? undefined : rowToRecord(row);
  }
}
