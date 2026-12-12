import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { MeshProtocolError, requireProtocol } from '../mesh/protocol.ts';
import type { MeshRpcCaller } from '../mesh/session.ts';
import type { MeshRpcChunkEmitter, MeshRpcHandler, MeshRpcRequest } from '../mesh/rpc.ts';
import type { TaskActor } from './tasks.ts';

export type AgentCapability = 'question' | 'work-context';
export type AgentMessageState = 'running' | 'succeeded' | 'failed';

export interface AgentQueryRequest {
  readonly requestId?: string;
  readonly capability: AgentCapability;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly idempotencyKey?: string;
}

export interface AgentContext {
  readonly project?: string;
  readonly repository?: string;
  readonly displayName?: string;
  readonly paths?: readonly { name: string; branch: string; status: string }[];
  readonly branch?: string;
  readonly status?: string;
}

export interface AgentQueryResult {
  readonly answer: string;
  readonly context?: AgentContext;
}

export interface AgentMessageRecord {
  readonly requestId: string;
  readonly requester: TaskActor;
  readonly capability: AgentCapability;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly state: AgentMessageState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly result?: AgentQueryResult;
  readonly errorCode?: string;
}

export interface AgentConnector {
  query(request: AgentConnectorRequest, signal: AbortSignal): Promise<AgentQueryResult>;
  queryStream?(request: AgentConnectorRequest, signal: AbortSignal, emit: (chunk: string) => void): Promise<AgentQueryResult>;
}

export interface AgentConnectorRequest extends AgentQueryRequest {
  readonly requestId: string;
  readonly requester: TaskActor;
}

export interface ProcessAgentConnectorOptions {
  readonly controlsVerified: boolean;
  readonly executable: string;
  readonly fixedArguments: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export type ProviderOutputFormat = 'text' | 'json' | 'codex-jsonl';

export interface ProviderAgentConnectorOptions {
  readonly controlsVerified: boolean;
  readonly executable: string;
  readonly fixedArguments: readonly string[];
  readonly outputFormat: ProviderOutputFormat;
  readonly workingDirectory: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly inheritEnvironment?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

const MAX_PROMPT_LENGTH = 16_384;
const MAX_ANSWER_LENGTH = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const ID_PATTERN = /^[0-9a-f-]{36}$/i;
const ACTOR_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const CAPABILITIES: readonly AgentCapability[] = ['question', 'work-context'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new MeshProtocolError('INVALID_REQUEST', `${name} is invalid`);
  }
  return value;
}

function capability(value: unknown): AgentCapability {
  if (value !== 'question' && value !== 'work-context') throw new MeshProtocolError('INVALID_REQUEST', 'agent capability is invalid');
  return value;
}

function deadline(value: string): string {
  const timestamp = Date.parse(value);
  requireProtocol(Number.isFinite(timestamp), 'INVALID_REQUEST', 'deadlineAt must be an ISO timestamp');
  const remaining = timestamp - Date.now();
  requireProtocol(remaining > 0, 'DEADLINE_EXCEEDED', 'agent query deadline has expired');
  requireProtocol(remaining <= 30 * 60 * 1000, 'INVALID_REQUEST', 'agent query deadline is too long');
  return new Date(timestamp).toISOString();
}

function actor(value: unknown): TaskActor {
  if (!isRecord(value)) throw new MeshProtocolError('INVALID_REQUEST', 'requester is invalid');
  const username = requiredString(value.username, 'requester username', 128);
  const deviceId = requiredString(value.deviceId, 'requester deviceId', 128);
  requireProtocol(ACTOR_ID_PATTERN.test(deviceId), 'INVALID_REQUEST', 'requester deviceId is invalid');
  return { username, deviceId };
}

export function validateAgentQueryRequest(value: unknown): AgentQueryRequest {
  if (!isRecord(value)) throw new MeshProtocolError('INVALID_REQUEST', 'agent query must be an object');
  const requestId = value.requestId === undefined ? undefined : requiredString(value.requestId, 'requestId', 128);
  if (requestId !== undefined) requireProtocol(ID_PATTERN.test(requestId), 'INVALID_REQUEST', 'requestId is invalid');
  const idempotencyKey = value.idempotencyKey === undefined ? undefined : requiredString(value.idempotencyKey, 'idempotencyKey', 128);
  if (idempotencyKey !== undefined) requireProtocol(ACTOR_ID_PATTERN.test(idempotencyKey), 'INVALID_REQUEST', 'idempotencyKey is invalid');
  return {
    ...(requestId === undefined ? {} : { requestId }),
    capability: capability(value.capability),
    prompt: requiredString(value.prompt, 'prompt', MAX_PROMPT_LENGTH),
    deadlineAt: deadline(requiredString(value.deadlineAt, 'deadlineAt', 64)),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

function safeLabel(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\')) {
    throw new MeshProtocolError('INVALID_REQUEST', `${name} is invalid`);
  }
  return value;
}

function redact(value: string): string {
  return value
    .replace(/-----BEGIN (?:[A-Z ]* )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]* )?PRIVATE KEY-----/g, '[private-key-redacted]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, '[credential-redacted]')
    .replace(/([A-Za-z]:\\[^\s"']+|\/[^\s"']+)/g, '[local-path-redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/(api[_-]?key|token|password|secret)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]');
}

export function validateAgentResult(value: unknown): AgentQueryResult {
  if (!isRecord(value)) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector output must be an object');
  const answer = redact(requiredString(value.answer, 'agent answer', MAX_ANSWER_LENGTH));
  let context: AgentContext | undefined;
  if (value.context !== undefined) {
    if (!isRecord(value.context)) throw new MeshProtocolError('INVALID_REQUEST', 'agent context is invalid');
    const project = safeLabel(value.context.project, 'context project');
    const repository = safeLabel(value.context.repository, 'context repository');
    const displayName = safeLabel(value.context.displayName, 'context displayName');
    let paths: { name: string; branch: string; status: string }[] | undefined;
    if (value.context.paths !== undefined) {
      if (!Array.isArray(value.context.paths) || value.context.paths.length === 0 || value.context.paths.length > 16) throw new MeshProtocolError('INVALID_REQUEST', 'context paths are invalid');
      paths = value.context.paths.map((item: unknown) => {
        if (!isRecord(item)) throw new MeshProtocolError('INVALID_REQUEST', 'context path is invalid');
        const name = safeLabel(item.name, 'context path name');
        const itemBranch = safeLabel(item.branch, 'context path branch');
        const itemStatus = safeLabel(item.status, 'context path status');
        if (name === undefined || itemBranch === undefined || itemStatus === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'context path is incomplete');
        return { name, branch: itemBranch, status: itemStatus };
      });
    }
    const branch = safeLabel(value.context.branch, 'context branch');
    const status = safeLabel(value.context.status, 'context status');
    context = {
      ...(project === undefined ? {} : { project }),
      ...(repository === undefined ? {} : { repository }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(paths === undefined ? {} : { paths }),
      ...(branch === undefined ? {} : { branch }),
      ...(status === undefined ? {} : { status }),
    };
  }
  return { answer, ...(context === undefined ? {} : { context }) };
}

function terminate(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  child.kill('SIGTERM');
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, shell: false });
    killer.unref();
  }
}

function checkedExecutable(executableValue: string): string {
  requireProtocol(isAbsolute(executableValue), 'INVALID_REQUEST', 'agent provider executable must be absolute');
  let executable: string;
  try { executable = realpathSync(executableValue); } catch { throw new MeshProtocolError('INVALID_REQUEST', 'agent provider executable was not found'); }
  requireProtocol(lstatSync(executable).isFile(), 'INVALID_REQUEST', 'agent provider executable must be a file');
  return executable;
}

function checkedEnvironment(options: { readonly inheritEnvironment?: boolean; readonly environment?: Readonly<Record<string, string>> }): Readonly<Record<string, string>> {
  const inherited: Record<string, string> = {};
  if (options.inheritEnvironment === true) {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) inherited[key] = value;
    }
  }
  return { ...inherited, ...(options.environment ?? {}) };
}

function providerTextFromJsonLines(output: string): string {
  const answers: string[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!isRecord(parsed)) continue;
    const item = isRecord(parsed.item) ? parsed.item : undefined;
    if (parsed.type === 'item.completed' && item !== undefined && item.type === 'agent_message' && typeof item.text === 'string') answers.push(item.text);
    if (parsed.type === 'response.output_text.done' && typeof parsed.text === 'string') answers.push(parsed.text);
  }
  const answer = answers.join('\n').trim();
  if (answer === '') throw new MeshProtocolError('INVALID_REQUEST', 'agent provider returned no assistant answer');
  return answer;
}

function providerTextFromJson(output: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { throw new MeshProtocolError('INVALID_REQUEST', 'agent provider returned invalid JSON'); }
  if (!isRecord(parsed)) throw new MeshProtocolError('INVALID_REQUEST', 'agent provider JSON output must be an object');
  const candidates = [parsed.result, parsed.response, parsed.output_text, parsed.text];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  throw new MeshProtocolError('INVALID_REQUEST', 'agent provider JSON output has no assistant answer');
}

function providerOutput(output: string, format: ProviderOutputFormat): AgentQueryResult {
  const answer = format === 'codex-jsonl' ? providerTextFromJsonLines(output) : format === 'json' ? providerTextFromJson(output) : output.trim();
  return validateAgentResult({ answer });
}

export class ProviderAgentConnector implements AgentConnector {
  private readonly executable: string;
  private readonly fixedArguments: readonly string[];
  private readonly outputFormat: ProviderOutputFormat;
  private readonly workingDirectory: string;
  private readonly environment: Readonly<Record<string, string>>;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  public constructor(options: ProviderAgentConnectorOptions) {
    requireProtocol(options.controlsVerified, 'ADAPTER_DISABLED', 'agent provider controls have not been verified');
    this.executable = checkedExecutable(options.executable);
    requireProtocol(options.fixedArguments.length > 0 && options.fixedArguments.every((argument) => argument.length <= 4096), 'INVALID_REQUEST', 'agent provider arguments are invalid');
    requireProtocol(options.fixedArguments.filter((argument) => argument === '{prompt}').length === 1, 'INVALID_REQUEST', 'agent provider arguments must contain exactly one {prompt} placeholder');
    requireProtocol(options.outputFormat === 'text' || options.outputFormat === 'json' || options.outputFormat === 'codex-jsonl', 'INVALID_REQUEST', 'agent provider output format is invalid');
    requireProtocol(isAbsolute(options.workingDirectory), 'INVALID_REQUEST', 'agent provider working directory must be absolute');
    let workingDirectory: string;
    try { workingDirectory = realpathSync(options.workingDirectory); } catch { throw new MeshProtocolError('INVALID_REQUEST', 'agent provider working directory was not found'); }
    requireProtocol(lstatSync(workingDirectory).isDirectory(), 'INVALID_REQUEST', 'agent provider working directory must be a directory');
    this.fixedArguments = [...options.fixedArguments];
    this.outputFormat = options.outputFormat;
    this.workingDirectory = workingDirectory;
    this.environment = checkedEnvironment(options);
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    requireProtocol(Number.isInteger(this.timeoutMs) && this.timeoutMs >= 1000 && this.timeoutMs <= MAX_TIMEOUT_MS, 'INVALID_REQUEST', 'agent provider timeout is invalid');
    requireProtocol(Number.isInteger(this.maxOutputBytes) && this.maxOutputBytes >= 1024 && this.maxOutputBytes <= MAX_OUTPUT_BYTES, 'INVALID_REQUEST', 'agent provider output limit is invalid');
  }

  public query(request: AgentConnectorRequest, signal: AbortSignal): Promise<AgentQueryResult> {
    return this.queryStream(request, signal, () => undefined);
  }

  public queryStream(request: AgentConnectorRequest, signal: AbortSignal, emit: (chunk: string) => void): Promise<AgentQueryResult> {
    if (signal.aborted) return Promise.reject(new MeshProtocolError('TASK_STATE', 'agent query was cancelled'));
    return new Promise<AgentQueryResult>((resolve, reject) => {
      const child = spawn(this.executable, this.fixedArguments.map((argument) => argument === '{prompt}' ? request.prompt : argument), { cwd: this.workingDirectory, env: this.environment, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let jsonLineBuffer = '';
      let errorOutput = '';
      let settled = false;
      const finish = (error: Error | undefined, result?: AgentQueryResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else if (result !== undefined) resolve(result);
        else reject(new MeshProtocolError('INTERNAL_ERROR', 'agent provider did not return a result'));
      };
      const onAbort = (): void => { terminate(child); finish(new MeshProtocolError('TASK_STATE', 'agent provider query was cancelled')); };
      let timer: NodeJS.Timeout;
      const refreshTimer = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => { terminate(child); finish(new MeshProtocolError('DEADLINE_EXCEEDED', 'agent provider became idle')); }, this.timeoutMs);
      };
      refreshTimer();
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        refreshTimer();
        output += chunk;
        if (Buffer.byteLength(output, 'utf8') > this.maxOutputBytes) {
          console.error(`[orangemesh] agent provider output exceeded ${this.maxOutputBytes} bytes for request ${request.requestId}`);
          terminate(child);
          finish(new MeshProtocolError('LIMIT_EXCEEDED', 'agent provider output is too large'));
        }
        if (this.outputFormat === 'text') emit(chunk);
        else if (this.outputFormat === 'codex-jsonl') {
          jsonLineBuffer += chunk;
          let newline = jsonLineBuffer.indexOf('\n');
          while (newline >= 0) {
            const line = jsonLineBuffer.slice(0, newline).trim();
            jsonLineBuffer = jsonLineBuffer.slice(newline + 1);
            if (line !== '') {
              try {
                const parsed: unknown = JSON.parse(line);
                if (isRecord(parsed)) {
                  const item = isRecord(parsed.item) ? parsed.item : undefined;
                  const text = parsed.type === 'item.completed' && item !== undefined && item.type === 'agent_message' && typeof item.text === 'string'
                    ? item.text : parsed.type === 'response.output_text.delta' && typeof parsed.delta === 'string' ? parsed.delta
                      : parsed.type === 'response.output_text.done' && typeof parsed.text === 'string' ? parsed.text : undefined;
                  if (text !== undefined && text.length > 0) emit(text);
                }
              } catch { /* incomplete or diagnostic JSON is handled after process exit */ }
            }
            newline = jsonLineBuffer.indexOf('\n');
          }
        }
      });
      child.stderr?.on('data', (chunk: string) => {
        refreshTimer();
        if (Buffer.byteLength(errorOutput, 'utf8') < 16_384) errorOutput += chunk;
      });
      child.once('error', (error: Error) => finish(new MeshProtocolError('UNAVAILABLE', `agent provider failed to start: ${error.message}`, true)));
      child.once('close', (code: number | null) => {
        if (settled) return;
        if (code !== 0) {
          const detail = redact(errorOutput.trim()).slice(0, 2_000);
          console.error(`[orangemesh] agent provider exited with code ${String(code)}${detail === '' ? '' : `: ${detail}`}`);
          finish(new MeshProtocolError('INTERNAL_ERROR', `agent provider exited with code ${String(code)}`));
          return;
        }
        try { finish(undefined, providerOutput(output, this.outputFormat)); }
        catch (error) { finish(error instanceof MeshProtocolError ? error : new MeshProtocolError('INVALID_REQUEST', 'agent provider output is invalid')); }
      });
    });
  }
}

export class ProcessAgentConnector implements AgentConnector {
  private readonly executable: string;
  private readonly fixedArguments: readonly string[];
  private readonly environment: Readonly<Record<string, string>>;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  public constructor(options: ProcessAgentConnectorOptions) {
    requireProtocol(options.controlsVerified, 'ADAPTER_DISABLED', 'agent connector controls have not been verified');
    requireProtocol(isAbsolute(options.executable), 'INVALID_REQUEST', 'agent connector executable must be absolute');
    requireProtocol(options.fixedArguments.every((argument) => argument.length <= 4096), 'INVALID_REQUEST', 'agent connector argument is too large');
    let executable: string;
    try { executable = realpathSync(options.executable); } catch { throw new MeshProtocolError('INVALID_REQUEST', 'agent connector executable was not found'); }
    requireProtocol(lstatSync(executable).isFile(), 'INVALID_REQUEST', 'agent connector executable must be a file');
    this.executable = executable;
    this.fixedArguments = [...options.fixedArguments];
    this.environment = { ...(options.environment ?? {}) };
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    requireProtocol(Number.isInteger(this.timeoutMs) && this.timeoutMs >= 1000 && this.timeoutMs <= MAX_TIMEOUT_MS, 'INVALID_REQUEST', 'agent connector timeout is invalid');
    requireProtocol(Number.isInteger(this.maxOutputBytes) && this.maxOutputBytes >= 1024 && this.maxOutputBytes <= MAX_OUTPUT_BYTES, 'INVALID_REQUEST', 'agent connector output limit is invalid');
  }

  public query(request: AgentConnectorRequest, signal: AbortSignal): Promise<AgentQueryResult> {
    if (signal.aborted) return Promise.reject(new MeshProtocolError('TASK_STATE', 'agent query was cancelled'));
    return new Promise<AgentQueryResult>((resolve, reject) => {
      const child = spawn(this.executable, this.fixedArguments, { cwd: process.cwd(), env: this.environment, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '';
      let settled = false;
      const finish = (error: Error | undefined, result?: AgentQueryResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else if (result !== undefined) resolve(result);
        else reject(new MeshProtocolError('INTERNAL_ERROR', 'agent connector did not return a result'));
      };
      const onAbort = (): void => { terminate(child); finish(new MeshProtocolError('TASK_STATE', 'agent query was cancelled')); };
      const timer = setTimeout(() => { terminate(child); finish(new MeshProtocolError('DEADLINE_EXCEEDED', 'agent connector exceeded its deadline')); }, this.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        output += chunk;
        if (Buffer.byteLength(output, 'utf8') > this.maxOutputBytes) {
          terminate(child);
          finish(new MeshProtocolError('LIMIT_EXCEEDED', 'agent connector output is too large'));
        }
      });
      child.once('error', (error: Error) => finish(new MeshProtocolError('UNAVAILABLE', `agent connector failed to start: ${error.message}`, true)));
      child.once('close', (code: number | null) => {
        if (settled) return;
        if (code !== 0) { finish(new MeshProtocolError('INTERNAL_ERROR', `agent connector exited with code ${String(code)}`)); return; }
        try { finish(undefined, validateAgentResult(JSON.parse(output))); }
        catch (error) { finish(error instanceof MeshProtocolError ? error : new MeshProtocolError('INVALID_REQUEST', 'agent connector output is not valid JSON')); }
      });
      child.stdin?.end(JSON.stringify({ v: 1, kind: 'orangemesh.agent-query', ...request }) + '\n');
    });
  }
}

export class SyntheticAgentConnector implements AgentConnector {
  public async query(request: AgentConnectorRequest, signal: AbortSignal): Promise<AgentQueryResult> {
    if (signal.aborted) throw new MeshProtocolError('TASK_STATE', 'agent query was cancelled');
    if (request.capability === 'work-context') return { answer: 'Synthetic agent context is active.', context: { project: 'synthetic-project', repository: 'synthetic-repository', branch: 'main', status: 'available' } };
    return { answer: `Synthetic agent received: ${request.prompt}` };
  }
}

export class DisabledAgentConnector implements AgentConnector {
  public async query(_request: AgentConnectorRequest, _signal: AbortSignal): Promise<AgentQueryResult> {
    throw new MeshProtocolError('ADAPTER_DISABLED', 'no local agent connector is enabled on this device');
  }
}

function now(): string { return new Date().toISOString(); }

function rowToMessage(row: Record<string, unknown>): AgentMessageRecord {
  const requestId = requiredString(row.request_id, 'stored requestId', 128);
  const requester = actor({ username: row.requester_username, deviceId: row.requester_device_id });
  const state = row.state;
  if (state !== 'running' && state !== 'succeeded' && state !== 'failed') throw new MeshProtocolError('INTERNAL_ERROR', 'stored agent message state is invalid');
  const result = row.result_json === null ? undefined : validateAgentResult(JSON.parse(String(row.result_json)));
  const errorCode = row.error_code === null ? undefined : String(row.error_code);
  return {
    requestId,
    requester,
    capability: capability(row.capability),
    prompt: requiredString(row.prompt, 'stored prompt', MAX_PROMPT_LENGTH),
    deadlineAt: requiredString(row.deadline_at, 'stored deadline', 64),
    state,
    createdAt: requiredString(row.created_at, 'stored createdAt', 64),
    updatedAt: requiredString(row.updated_at, 'stored updatedAt', 64),
    ...(result === undefined ? {} : { result }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

export class AgentMessageStore {
  private readonly database: DatabaseSync;

  public constructor(databasePath: string) {
    if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new DatabaseSync(databasePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS agent_schema_version (version INTEGER NOT NULL);
      INSERT INTO agent_schema_version (version) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM agent_schema_version);
      CREATE TABLE IF NOT EXISTS agent_messages (
        request_id TEXT PRIMARY KEY,
        requester_username TEXT NOT NULL,
        requester_device_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        prompt TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        idempotency_key TEXT,
        UNIQUE(requester_device_id, idempotency_key)
      );
    `);
    const version = this.database.prepare('SELECT version FROM agent_schema_version').get() as { version?: unknown } | undefined;
    requireProtocol(version?.version === 1, 'INTERNAL_ERROR', 'unsupported agent message store schema');
  }

  public close(): void { this.database.close(); }

  public admit(requester: TaskActor, input: AgentQueryRequest): AgentMessageRecord {
    const normalized = validateAgentQueryRequest(input);
    const requestId = normalized.requestId ?? randomUUID();
    const existing = this.database.prepare('SELECT * FROM agent_messages WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
    if (existing !== undefined) {
      const record = rowToMessage(existing);
      requireProtocol(record.requester.deviceId === requester.deviceId && record.prompt === normalized.prompt && record.capability === normalized.capability, 'CONFLICT', 'requestId was already used for a different agent query');
      return record;
    }
    if (normalized.idempotencyKey !== undefined) {
      const duplicate = this.database.prepare('SELECT * FROM agent_messages WHERE requester_device_id = ? AND idempotency_key = ?').get(requester.deviceId, normalized.idempotencyKey) as Record<string, unknown> | undefined;
      if (duplicate !== undefined) {
        const record = rowToMessage(duplicate);
        requireProtocol(record.prompt === normalized.prompt && record.capability === normalized.capability && record.deadlineAt === normalized.deadlineAt, 'CONFLICT', 'idempotency key was already used for a different agent query');
        return record;
      }
    }
    const timestamp = now();
    this.database.prepare('INSERT INTO agent_messages (request_id, requester_username, requester_device_id, capability, prompt, deadline_at, state, created_at, updated_at, result_json, error_code, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(requestId, requester.username, requester.deviceId, normalized.capability, normalized.prompt, normalized.deadlineAt, 'running', timestamp, timestamp, normalized.idempotencyKey ?? null);
    return this.get(requestId);
  }

  public get(requestId: string): AgentMessageRecord {
    const row = this.database.prepare('SELECT * FROM agent_messages WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
    if (row === undefined) throw new MeshProtocolError('NOT_FOUND', 'agent message was not found');
    return rowToMessage(row);
  }

  public findExisting(requester: TaskActor, input: AgentQueryRequest): AgentMessageRecord | undefined {
    const normalized = validateAgentQueryRequest(input);
    const requestId = normalized.requestId;
    const row = requestId === undefined
      ? (normalized.idempotencyKey === undefined ? undefined : this.database.prepare('SELECT * FROM agent_messages WHERE requester_device_id = ? AND idempotency_key = ?').get(requester.deviceId, normalized.idempotencyKey) as Record<string, unknown> | undefined)
      : this.database.prepare('SELECT * FROM agent_messages WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const record = rowToMessage(row);
    requireProtocol(record.requester.deviceId === requester.deviceId && record.prompt === normalized.prompt && record.capability === normalized.capability, 'CONFLICT', 'agent query identity or input does not match the existing request');
    return record;
  }

  public succeed(requestId: string, result: AgentQueryResult): AgentMessageRecord {
    const checked = validateAgentResult(result);
    this.database.prepare('UPDATE agent_messages SET state = ?, updated_at = ?, result_json = ?, error_code = NULL WHERE request_id = ? AND state = ?').run('succeeded', now(), JSON.stringify(checked), requestId, 'running');
    return this.get(requestId);
  }

  public fail(requestId: string, errorCode: string): AgentMessageRecord {
    this.database.prepare('UPDATE agent_messages SET state = ?, updated_at = ?, error_code = ? WHERE request_id = ? AND state = ?').run('failed', now(), errorCode, requestId, 'running');
    return this.get(requestId);
  }

  public recoverInterrupted(): void {
    this.database.prepare('UPDATE agent_messages SET state = ?, updated_at = ?, error_code = ? WHERE state = ?').run('failed', now(), 'DAEMON_RESTARTED', 'running');
  }
}

export class AgentBroker {
  private readonly store: AgentMessageStore;
  private readonly connector: AgentConnector;
  private readonly capabilities: ReadonlySet<AgentCapability>;

  public constructor(store: AgentMessageStore, connector: AgentConnector, capabilities: readonly AgentCapability[]) {
    requireProtocol(capabilities.length > 0 && capabilities.every((item) => CAPABILITIES.includes(item)), 'INVALID_REQUEST', 'agent connector capabilities are invalid');
    this.store = store;
    this.connector = connector;
    this.capabilities = new Set(capabilities);
    this.store.recoverInterrupted();
  }

  public async query(requester: TaskActor, input: AgentQueryRequest, emit?: MeshRpcChunkEmitter): Promise<AgentMessageRecord> {
    const normalized = validateAgentQueryRequest(input);
    requireProtocol(this.capabilities.has(normalized.capability), 'FORBIDDEN', `agent connector does not provide ${normalized.capability}`);
    const existing = this.store.findExisting(requester, normalized);
    if (existing !== undefined) return existing;
    const record = this.store.admit(requester, normalized);
    if (record.state !== 'running') return record;
    const controller = new AbortController();
    let idleTimer = setTimeout(() => undefined, 0);
    const refreshIdleTimer = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), Math.min(5 * 60 * 1000, Math.max(1, Date.parse(record.deadlineAt) - Date.now())));
    };
    refreshIdleTimer();
    try {
      const connectorRequest = { requestId: record.requestId, requester: record.requester, capability: record.capability, prompt: record.prompt, deadlineAt: record.deadlineAt };
      const result = this.connector.queryStream === undefined
        ? await this.connector.query(connectorRequest, controller.signal)
        : await this.connector.queryStream(connectorRequest, controller.signal, (chunk) => { refreshIdleTimer(); emit?.(chunk); });
      return this.store.succeed(record.requestId, result);
    } catch (error) {
      const code = error instanceof MeshProtocolError ? error.code : 'INTERNAL_ERROR';
      return this.store.fail(record.requestId, code);
    } finally { clearTimeout(idleTimer); }
  }

  public handler(peerActor: TaskActor, expectedPeerFingerprint: string): MeshRpcHandler {
    return async (request: MeshRpcRequest, peerFingerprint: string, emit?: MeshRpcChunkEmitter): Promise<unknown> => {
      if (request.type !== 'agent.query') throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported agent RPC type');
      if (peerFingerprint !== expectedPeerFingerprint) throw new MeshProtocolError('UNAUTHORIZED', 'peer certificate is not bound to the agent requester');
      const input = validateAgentQueryRequest(request.payload);
      return publicAgentMessage(await this.query(peerActor, input, emit));
    };
  }
}

export class RemoteAgentClient {
  private readonly caller: MeshRpcCaller;
  private readonly target: TaskActor;
  private readonly requester: TaskActor | undefined;
  private readonly store: AgentMessageStore | undefined;

  public constructor(caller: MeshRpcCaller, target: TaskActor, requester?: TaskActor, store?: AgentMessageStore) {
    this.caller = caller;
    this.target = target;
    this.requester = requester;
    this.store = store;
  }

  public get targetActor(): TaskActor { return this.target; }

  public async query(input: AgentQueryRequest, onChunk?: (chunk: string) => void): Promise<AgentMessageRecord> {
    const request: AgentQueryRequest = { ...input, requestId: input.requestId ?? randomUUID() };
    const localRecord = this.requester === undefined || this.store === undefined ? undefined : this.store.admit(this.requester, request);
    if (localRecord !== undefined && localRecord.state !== 'running') return localRecord;
    try {
      const streamCaller = this.caller.callStream;
      const value = streamCaller === undefined
        ? await this.caller.call('agent.query', request)
        : await streamCaller.call(this.caller, 'agent.query', request, (chunk) => onChunk?.(chunk));
      const remote = this.parseResponse(value, request.requestId as string);
      if (this.store !== undefined && localRecord !== undefined) return remote.state === 'succeeded' && remote.result !== undefined
        ? this.store.succeed(remote.requestId, remote.result)
        : this.store.fail(remote.requestId, remote.errorCode ?? 'INTERNAL_ERROR');
      return remote;
    } catch (error) {
      if (this.store !== undefined && localRecord !== undefined) return this.store.fail(localRecord.requestId, error instanceof MeshProtocolError ? error.code : 'INTERNAL_ERROR');
      throw error;
    }
  }

  private parseResponse(value: unknown, expectedRequestId: string): AgentMessageRecord {
    if (!isRecord(value) || value.requestId !== expectedRequestId || typeof value.state !== 'string' || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'remote agent response is invalid');
    if (value.state !== 'running' && value.state !== 'succeeded' && value.state !== 'failed') throw new MeshProtocolError('INVALID_REQUEST', 'remote agent state is invalid');
    const result = value.result === undefined ? undefined : validateAgentResult(value.result);
    return {
      requestId: value.requestId,
      requester: this.target,
      capability: capability(value.capability),
      prompt: requiredString(value.prompt, 'remote prompt', MAX_PROMPT_LENGTH),
      deadlineAt: requiredString(value.deadlineAt, 'remote deadline', 64),
      state: value.state,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      ...(result === undefined ? {} : { result }),
      ...(value.errorCode === undefined ? {} : { errorCode: String(value.errorCode) }),
    };
  }
}

export function publicAgentMessage(record: AgentMessageRecord): Record<string, unknown> {
  return {
    requestId: record.requestId,
    capability: record.capability,
    prompt: record.prompt,
    deadlineAt: record.deadlineAt,
    state: record.state,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.result === undefined ? {} : { result: record.result }),
    ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
  };
}
