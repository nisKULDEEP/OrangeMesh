import type { Phase0ProbeConfiguration } from '../phase0/network.ts';
import { requestMeshRpc, type MeshRpcHandler, type MeshRpcRequest } from '../phase1/rpc.ts';
import { MeshProtocolError } from '../phase1/protocol.ts';
import type { MeshRpcCaller } from '../phase1/session.ts';
import { TaskService } from './service.ts';
import { validateTaskRequest, type TaskActor, type TaskRecord, type TaskRequest, type TaskResult, type TaskState, type TaskKind } from './tasks.ts';
import { validateAdapterResult } from '../phase3/adapter.ts';

export interface RemoteTaskRecord {
  readonly taskId: string;
  readonly kind: TaskKind;
  readonly repoAlias: string;
  readonly state: TaskState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deadlineAt: string;
  readonly result?: TaskResult;
  readonly errorCode?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toRemoteRecord(record: TaskRecord): RemoteTaskRecord {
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

function parseTaskRequest(value: unknown): TaskRequest {
  if (!isRecord(value) || (value.kind !== 'question' && value.kind !== 'delegated_read') || typeof value.repoAlias !== 'string' || typeof value.prompt !== 'string' || typeof value.deadlineAt !== 'string') {
    throw new MeshProtocolError('INVALID_REQUEST', 'task.submit payload is invalid');
  }
  if (value.taskId !== undefined && typeof value.taskId !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'taskId is invalid');
  if (value.idempotencyKey !== undefined && typeof value.idempotencyKey !== 'string') throw new MeshProtocolError('INVALID_REQUEST', 'idempotencyKey is invalid');
  const request: TaskRequest = {
    kind: value.kind,
    repoAlias: value.repoAlias,
    prompt: value.prompt,
    deadlineAt: value.deadlineAt,
    ...(value.taskId === undefined ? {} : { taskId: value.taskId }),
    ...(value.idempotencyKey === undefined ? {} : { idempotencyKey: value.idempotencyKey }),
  };
  validateTaskRequest(request);
  return request;
}

function taskId(payload: unknown): string {
  if (!isRecord(payload) || typeof payload.taskId !== 'string' || payload.taskId.length === 0 || payload.taskId.length > 128) throw new MeshProtocolError('INVALID_REQUEST', 'taskId is invalid');
  return payload.taskId;
}

export function createTaskRpcHandler(tasks: TaskService, peerActor: TaskActor, expectedPeerFingerprint: string): MeshRpcHandler {
  return (request: MeshRpcRequest, peerFingerprint: string): unknown => {
    if (peerFingerprint !== expectedPeerFingerprint) throw new MeshProtocolError('UNAUTHORIZED', 'peer certificate is not bound to the configured task principal');
    if (request.type === 'task.submit') return toRemoteRecord(tasks.submit(peerActor, parseTaskRequest(request.payload)));
    const id = taskId(request.payload);
    if (request.type === 'task.status') return toRemoteRecord(tasks.status(peerActor, id));
    if (request.type === 'task.result') {
      const record = tasks.status(peerActor, id);
      if (record.state !== 'succeeded') throw new MeshProtocolError('TASK_STATE', `task is ${record.state}, not succeeded`);
      return toRemoteRecord(record);
    }
    if (request.type === 'task.cancel') return toRemoteRecord(tasks.cancel(peerActor, id));
    throw new MeshProtocolError('INVALID_REQUEST', 'Unsupported task RPC type');
  };
}

export class RemoteTaskClient {
  private readonly caller: MeshRpcCaller;
  private readonly target: TaskActor;

  public constructor(
    transport: Phase0ProbeConfiguration | MeshRpcCaller,
    target: TaskActor,
  ) {
    this.caller = 'call' in transport
      ? transport
      : { call: (type: string, payload: unknown): Promise<unknown> => requestMeshRpc(transport, type, payload) };
    this.target = target;
  }

  public async submit(request: TaskRequest): Promise<RemoteTaskRecord> {
    return this.call('task.submit', request);
  }

  public async status(taskIdValue: string): Promise<RemoteTaskRecord> {
    return this.call('task.status', { taskId: taskIdValue });
  }

  public async result(taskIdValue: string): Promise<RemoteTaskRecord> {
    return this.call('task.result', { taskId: taskIdValue });
  }

  public async cancel(taskIdValue: string): Promise<RemoteTaskRecord> {
    return this.call('task.cancel', { taskId: taskIdValue });
  }

  public get targetActor(): TaskActor {
    return this.target;
  }

  private async call(type: string, payload: unknown): Promise<RemoteTaskRecord> {
    const value = await this.caller.call(type, payload);
    if (!isRecord(value) || typeof value.taskId !== 'string' || (value.kind !== 'question' && value.kind !== 'delegated_read') || typeof value.repoAlias !== 'string' || typeof value.state !== 'string' || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string' || typeof value.deadlineAt !== 'string') {
      throw new MeshProtocolError('INVALID_REQUEST', 'remote task response is invalid');
    }
    if (value.state !== 'queued' && value.state !== 'running' && value.state !== 'succeeded' && value.state !== 'failed' && value.state !== 'cancelled') throw new MeshProtocolError('INVALID_REQUEST', 'remote task state is invalid');
    return {
      taskId: value.taskId,
      kind: value.kind,
      repoAlias: value.repoAlias,
      state: value.state,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      deadlineAt: value.deadlineAt,
      ...(value.result === undefined ? {} : { result: validateAdapterResult(value.result) }),
      ...(value.errorCode === undefined ? {} : { errorCode: String(value.errorCode) }),
    };
  }
}
