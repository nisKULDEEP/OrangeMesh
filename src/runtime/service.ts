import { MeshProtocolError } from '../mesh/protocol.ts';
import { RepositoryPolicy } from './repository.ts';
import { TaskStore, type TaskActor, type TaskRecord, type TaskRequest } from './tasks.ts';
import { validateAdapterResult, type ReadOnlyAdapter } from '../adapters/adapter.ts';

export interface TaskServiceOptions {
  readonly maxConcurrent?: number;
}

export class TaskService {
  private readonly active = new Map<string, AbortController>();
  private readonly pending: TaskRecord[] = [];
  private readonly maxConcurrent: number;
  private readonly store: TaskStore;
  private readonly repositories: RepositoryPolicy;
  private readonly adapter: ReadOnlyAdapter;

  public constructor(
    store: TaskStore,
    repositories: RepositoryPolicy,
    adapter: ReadOnlyAdapter,
    options: TaskServiceOptions = {},
  ) {
    this.store = store;
    this.repositories = repositories;
    this.adapter = adapter;
    this.maxConcurrent = options.maxConcurrent ?? 2;
    if (!Number.isInteger(this.maxConcurrent) || this.maxConcurrent < 1 || this.maxConcurrent > 16) {
      throw new MeshProtocolError('INVALID_REQUEST', 'maxConcurrent must be between 1 and 16');
    }
    this.store.recoverInterrupted();
  }

  public submit(actor: TaskActor, request: TaskRequest): TaskRecord {
    const repository = this.repositories.authorize(actor, request.repoAlias, 'read');
    const record = this.store.admit(actor, request);
    if (record.state === 'queued' && !this.active.has(record.taskId) && !this.pending.some((item) => item.taskId === record.taskId)) {
      this.pending.push(record);
      this.pump();
    }
    void repository;
    return record;
  }

  public status(actor: TaskActor, taskId: string): TaskRecord {
    return this.store.get(actor, taskId);
  }

  public cancel(actor: TaskActor, taskId: string): TaskRecord {
    const record = this.store.cancel(actor, taskId);
    this.active.get(taskId)?.abort();
    return record;
  }

  public async waitForIdle(): Promise<void> {
    while (this.pending.length > 0 || this.active.size > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  private pump(): void {
    while (this.active.size < this.maxConcurrent && this.pending.length > 0) {
      const next = this.pending.shift();
      if (next === undefined) return;
      const started = this.store.start(next.taskId);
      if (started.state !== 'running') continue;
      const controller = new AbortController();
      this.active.set(next.taskId, controller);
      void this.run(started, controller);
    }
  }

  private async run(record: TaskRecord, controller: AbortController): Promise<void> {
    const remaining = Date.parse(record.deadlineAt) - Date.now();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    try {
      const repository = this.repositories.authorize(record.requester, record.repoAlias, 'read');
      const results = [];
      for (const path of repository.paths) {
        if (controller.signal.aborted) throw new MeshProtocolError('DEADLINE_EXCEEDED', 'task was cancelled');
        const result = await this.adapter.execute({ actor: record.requester, repository: { ...repository, root: path.path, paths: [path] }, prompt: record.prompt }, controller.signal);
        results.push({ path, result });
      }
      const result = results.length === 1 ? results[0]!.result : validateAdapterResult({
        answer: results.map((item) => `[${item.path.name}]\n${item.result.answer}`).join('\n\n'),
        references: results.flatMap((item) => item.result.references.map((reference) => ({ ...reference, path: `${item.path.name}/${reference.path}` }))),
      });
      if (controller.signal.aborted) {
        this.store.fail(record.taskId, 'DEADLINE_EXCEEDED');
      } else {
        this.store.succeed(record.taskId, result);
      }
    } catch (error) {
      const errorCode = error instanceof MeshProtocolError ? error.code : 'INTERNAL_ERROR';
      const current = this.store.get(record.requester, record.taskId);
      if (current.state === 'running') this.store.fail(record.taskId, errorCode);
    } finally {
      clearTimeout(timer);
      this.active.delete(record.taskId);
      this.pump();
    }
  }
}
