import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { MeshProtocolError } from '../phase1/protocol.ts';
import type { DirectoryStore } from '../phase1/directory.ts';
import { TaskService } from './service.ts';
import type { TaskActor, TaskKind, TaskRecord, TaskRequest } from './tasks.ts';
import { RemoteTaskClient } from './remote.ts';
import type { RemoteTaskRecord } from './remote.ts';
import type { AgentCapability, AgentMessageRecord, AgentQueryRequest, RemoteAgentClient } from './agent.ts';

const MCP_VERSION = '2025-06-18';
const MAX_LINE_LENGTH = 256 * 1024;

interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

interface MeshMcpApi {
  discoverAgents(cursor?: number, limit?: number): unknown;
  discoverAgent(username: string): unknown;
  submit(kind: TaskKind, input: TaskInput): TaskRecord | RemoteTaskRecord | Promise<TaskRecord | RemoteTaskRecord>;
  status(taskId: string): TaskRecord | RemoteTaskRecord | Promise<TaskRecord | RemoteTaskRecord>;
  result(taskId: string): unknown | Promise<unknown>;
  cancel(taskId: string): TaskRecord | RemoteTaskRecord | Promise<TaskRecord | RemoteTaskRecord>;
  queryPeer(input: PeerQueryInput, onChunk?: (chunk: string) => void): Promise<AgentMessageRecord>;
}

interface TaskInput {
  readonly username: string;
  readonly deviceId?: string;
  readonly repoAlias: string;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly idempotencyKey?: string;
}

interface PeerQueryInput {
  readonly username: string;
  readonly deviceId?: string;
  readonly capability: AgentCapability;
  readonly prompt: string;
  readonly deadlineAt: string;
  readonly idempotencyKey?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new MeshProtocolError('INVALID_REQUEST', message);
  return value;
}

function requireText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) throw new MeshProtocolError('INVALID_REQUEST', `${name} is invalid`);
  return value;
}

function parseRequest(value: unknown): JsonRpcRequest {
  const record = requireRecord(value, 'JSON-RPC request must be an object');
  if (record.jsonrpc !== '2.0' || typeof record.method !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'invalid JSON-RPC request');
  if (record.id !== undefined && record.id !== null && typeof record.id !== 'string' && typeof record.id !== 'number') throw new MeshProtocolError('INVALID_REQUEST', 'JSON-RPC id is invalid');
  return {
    jsonrpc: '2.0',
    ...(record.id === undefined ? {} : { id: record.id as string | number | null }),
    method: record.method,
    ...(record.params === undefined ? {} : { params: record.params }),
  };
}

function publicTask(record: TaskRecord | RemoteTaskRecord): Record<string, unknown> {
  return {
    taskId: record.taskId,
    kind: record.kind,
    repoAlias: record.repoAlias,
    state: record.state,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deadlineAt: record.deadlineAt,
    ...(record.result === undefined ? {} : { result: record.result }),
    ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
  };
}

function toolDefinitions(): readonly Record<string, unknown>[] {
  const empty = { type: 'object', additionalProperties: false };
  const taskInput = {
    type: 'object',
    additionalProperties: false,
    required: ['username', 'repoAlias', 'prompt'],
    properties: {
      username: { type: 'string', minLength: 1, maxLength: 128 },
      deviceId: { type: 'string', minLength: 1, maxLength: 128 },
      repoAlias: { type: 'string', minLength: 1, maxLength: 64 },
      prompt: { type: 'string', minLength: 1, maxLength: 16_384 },
      deadlineSeconds: { type: 'integer', minimum: 1, maximum: 1800 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
    },
  };
  return [
    { name: 'discover_agents', description: 'List currently trusted, non-expired private endpoints.', inputSchema: { ...empty, properties: { cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
    { name: 'discover_agent', description: 'Find a trusted agent by username.', inputSchema: { type: 'object', additionalProperties: false, required: ['username'], properties: { username: { type: 'string', minLength: 1, maxLength: 128 } } } },
    { name: 'peer_query', description: 'Ask a configured peer agent a bounded question or request its current work context.', inputSchema: { type: 'object', additionalProperties: false, required: ['username', 'prompt'], properties: { username: { type: 'string', minLength: 1, maxLength: 128 }, deviceId: { type: 'string', minLength: 1, maxLength: 128 }, capability: { type: 'string', enum: ['question', 'work-context'] }, prompt: { type: 'string', minLength: 1, maxLength: 16_384 }, deadlineSeconds: { type: 'integer', minimum: 1, maximum: 600 }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 } } } },
    { name: 'ask_agent', description: 'Submit a read-only question for an approved repository alias.', inputSchema: taskInput },
    { name: 'delegate_task', description: 'Submit a bounded read-only delegated task.', inputSchema: taskInput },
    { name: 'get_task_status', description: 'Read the state of a task owned by this local identity.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string', minLength: 1, maxLength: 128 } } } },
    { name: 'get_task_result', description: 'Read a completed task result owned by this local identity.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string', minLength: 1, maxLength: 128 } } } },
    { name: 'cancel_task', description: 'Cancel a queued or running task owned by this local identity.', inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string', minLength: 1, maxLength: 128 } } } },
  ];
}

function taskInput(argumentsValue: unknown): TaskInput {
  const args = requireRecord(argumentsValue, 'tool arguments must be an object');
  const username = requireText(args.username, 'username', 128);
  const deviceId = args.deviceId === undefined ? undefined : requireText(args.deviceId, 'deviceId', 128);
  const repoAlias = requireText(args.repoAlias, 'repoAlias', 64);
  const prompt = requireText(args.prompt, 'prompt', 16_384);
  const seconds = args.deadlineSeconds === undefined ? 1740 : args.deadlineSeconds;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 1800) throw new MeshProtocolError('INVALID_REQUEST', 'deadlineSeconds is invalid');
  const idempotencyKey = args.idempotencyKey === undefined ? undefined : requireText(args.idempotencyKey, 'idempotencyKey', 128);
  return {
    username,
    ...(deviceId === undefined ? {} : { deviceId }),
    repoAlias,
    prompt,
    deadlineAt: new Date(Date.now() + seconds * 1000).toISOString(),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

function peerQueryInput(argumentsValue: unknown): PeerQueryInput {
  const args = requireRecord(argumentsValue, 'tool arguments must be an object');
  const username = requireText(args.username, 'username', 128);
  const deviceId = args.deviceId === undefined ? undefined : requireText(args.deviceId, 'deviceId', 128);
  const capability = args.capability === undefined ? 'question' : args.capability;
  if (capability !== 'question' && capability !== 'work-context') throw new MeshProtocolError('INVALID_REQUEST', 'capability is invalid');
  const prompt = requireText(args.prompt, 'prompt', 16_384);
  const seconds = args.deadlineSeconds === undefined ? 1740 : args.deadlineSeconds;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 600) throw new MeshProtocolError('INVALID_REQUEST', 'deadlineSeconds is invalid');
  const idempotencyKey = args.idempotencyKey === undefined ? undefined : requireText(args.idempotencyKey, 'idempotencyKey', 128);
  return { username, ...(deviceId === undefined ? {} : { deviceId }), capability, prompt, deadlineAt: new Date(Date.now() + seconds * 1000).toISOString(), ...(idempotencyKey === undefined ? {} : { idempotencyKey }) };
}

export class LocalMcpApi implements MeshMcpApi {
  private readonly actor: TaskActor;
  private readonly directory: DirectoryStore;
  private readonly tasks: TaskService;
  private readonly remote: RemoteTaskClient | undefined;
  private readonly remoteAgent: RemoteAgentClient | undefined;

  public constructor(
    actor: TaskActor,
    directory: DirectoryStore,
    tasks: TaskService,
    remote?: RemoteTaskClient,
    remoteAgent?: RemoteAgentClient,
  ) {
    this.actor = actor;
    this.directory = directory;
    this.tasks = tasks;
    this.remote = remote;
    this.remoteAgent = remoteAgent;
  }

  public discoverAgents(cursor?: number, limit?: number): unknown {
    return this.directory.list(cursor, limit);
  }

  public discoverAgent(username: string): unknown {
    return this.directory.lookup(username);
  }

  public queryPeer(input: PeerQueryInput, onChunk?: (chunk: string) => void): Promise<AgentMessageRecord> {
    if (this.remoteAgent === undefined || input.username !== this.remoteAgent.targetActor.username || (input.deviceId !== undefined && input.deviceId !== this.remoteAgent.targetActor.deviceId)) {
      return Promise.reject(new MeshProtocolError('NOT_FOUND', 'requested agent is not configured as a peer'));
    }
    const request: AgentQueryRequest = {
      capability: input.capability,
      prompt: input.prompt,
      deadlineAt: input.deadlineAt,
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
    };
    return this.remoteAgent.query(request, onChunk);
  }

  public submit(kind: TaskKind, input: TaskInput): TaskRecord | Promise<RemoteTaskRecord> {
    const { username, deviceId, ...requestInput } = input;
    const request: TaskRequest = { kind, ...requestInput };
    if (username === this.actor.username && (deviceId === undefined || deviceId === this.actor.deviceId)) return this.tasks.submit(this.actor, request);
    if (this.remote === undefined || username !== this.remote.targetActor.username || (deviceId !== undefined && deviceId !== this.remote.targetActor.deviceId)) throw new MeshProtocolError('NOT_FOUND', 'requested agent is not configured as a peer');
    return this.remote.submit(request);
  }

  public async status(taskId: string): Promise<TaskRecord | RemoteTaskRecord> {
    try {
      return this.tasks.status(this.actor, taskId);
    } catch (error) {
      if (!(error instanceof MeshProtocolError) || error.code !== 'NOT_FOUND' || this.remote === undefined) throw error;
      return this.remote.status(taskId);
    }
  }

  public async result(taskId: string): Promise<unknown> {
    try {
      const record = this.tasks.status(this.actor, taskId);
      if (record.state !== 'succeeded') throw new MeshProtocolError('TASK_STATE', `task is ${record.state}, not succeeded`);
      return record.result;
    } catch (error) {
      if (!(error instanceof MeshProtocolError) || error.code !== 'NOT_FOUND' || this.remote === undefined) throw error;
      const record = await this.remote.result(taskId);
      if (record.state !== 'succeeded') throw new MeshProtocolError('TASK_STATE', `task is ${record.state}, not succeeded`);
      return record.result;
    }
  }

  public async cancel(taskId: string): Promise<TaskRecord | RemoteTaskRecord> {
    try {
      return this.tasks.cancel(this.actor, taskId);
    } catch (error) {
      if (!(error instanceof MeshProtocolError) || error.code !== 'NOT_FOUND' || this.remote === undefined) throw error;
      return this.remote.cancel(taskId);
    }
  }
}

export class McpStdioServer {
  private readonly api: MeshMcpApi;
  private readonly input: Readable;
  private readonly output: Writable;

  public constructor(api: MeshMcpApi, input: Readable, output: Writable) {
    this.api = api;
    this.input = input;
    this.output = output;
  }

  public async start(): Promise<void> {
    const lines = createInterface({ input: this.input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (line.length > MAX_LINE_LENGTH) {
        this.writeError(null, new MeshProtocolError('TOO_LARGE', 'JSON-RPC message is too large'));
        continue;
      }
      try {
        const request = parseRequest(JSON.parse(line));
        if (request.id === undefined) {
          await this.handle(request);
        } else {
          await this.handleWithResponse(request);
        }
      } catch (error) {
        const protocolError = error instanceof MeshProtocolError ? error : new MeshProtocolError('INVALID_REQUEST', 'invalid JSON-RPC message');
        this.writeError(null, protocolError);
      }
    }
  }

  private async handleWithResponse(request: JsonRpcRequest): Promise<void> {
    try {
      const result = await this.handle(request);
      this.write({ jsonrpc: '2.0', id: request.id, result });
    } catch (error) {
      const protocolError = error instanceof MeshProtocolError ? error : new MeshProtocolError('INTERNAL_ERROR', 'request failed');
      this.writeError(request.id ?? null, protocolError);
    }
  }

  private async handle(request: JsonRpcRequest): Promise<unknown> {
    switch (request.method) {
      case 'initialize':
        return { protocolVersion: MCP_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'orangemesh', version: '1.0.0-beta.1' } };
      case 'notifications/initialized':
        return undefined;
      case 'tools/list':
        return { tools: toolDefinitions() };
      case 'tools/call':
        return this.callTool(request.params);
      default:
        throw new MeshProtocolError('NOT_FOUND', `method ${request.method} is not supported`);
    }
  }

  private async callTool(params: unknown): Promise<unknown> {
    const value = requireRecord(params, 'tools/call params are required');
    const name = requireText(value.name, 'tool name', 64);
    const args = value.arguments;
    let result: unknown;
    switch (name) {
      case 'discover_agents': {
        const parsed = args === undefined ? {} : requireRecord(args, 'arguments must be an object');
        const cursor = parsed.cursor === undefined ? undefined : parsed.cursor;
        const limit = parsed.limit === undefined ? undefined : parsed.limit;
        if ((cursor !== undefined && typeof cursor !== 'number') || (limit !== undefined && typeof limit !== 'number')) throw new MeshProtocolError('INVALID_REQUEST', 'directory paging arguments are invalid');
        if ((cursor !== undefined && (!Number.isInteger(cursor) || cursor < 0)) || (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))) throw new MeshProtocolError('INVALID_REQUEST', 'directory paging arguments are invalid');
        result = this.api.discoverAgents(cursor, limit);
        break;
      }
      case 'discover_agent':
        result = this.api.discoverAgent(requireText(requireRecord(args, 'arguments are required').username, 'username', 128));
        break;
      case 'peer_query':
        result = await this.api.queryPeer(peerQueryInput(args));
        break;
      case 'ask_agent':
        result = publicTask(await this.api.submit('question', taskInput(args)));
        break;
      case 'delegate_task':
        result = publicTask(await this.api.submit('delegated_read', taskInput(args)));
        break;
      case 'get_task_status':
        result = publicTask(await this.api.status(requireText(requireRecord(args, 'arguments are required').taskId, 'taskId', 128)));
        break;
      case 'get_task_result':
        result = this.api.result(requireText(requireRecord(args, 'arguments are required').taskId, 'taskId', 128));
        break;
      case 'cancel_task':
        result = publicTask(await this.api.cancel(requireText(requireRecord(args, 'arguments are required').taskId, 'taskId', 128)));
        break;
      default:
        throw new MeshProtocolError('NOT_FOUND', `tool ${name} is not supported`);
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  }

  private write(value: unknown): void {
    this.output.write(`${JSON.stringify(value)}\n`);
  }

  private writeError(id: string | number | null, error: MeshProtocolError): void {
    this.write({ jsonrpc: '2.0', id, error: { code: -32000, message: error.message, data: { code: error.code, retryable: error.retryable } } });
  }
}
