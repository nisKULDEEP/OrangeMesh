import { isAbsolute, normalize } from 'node:path';
import { MeshProtocolError, requireProtocol } from '../phase1/protocol.ts';
import type { AuthorizedRepository } from '../phase2/repository.ts';
import type { TaskActor, TaskResult } from '../phase2/tasks.ts';

export interface AdapterContext {
  readonly actor: TaskActor;
  readonly repository: AuthorizedRepository;
  readonly prompt: string;
}

export interface ReadOnlyAdapter {
  execute(context: AdapterContext, signal: AbortSignal): Promise<TaskResult>;
}

function redact(value: string): string {
  return value
    .replace(/([A-Za-z]:\\[^\s"']+|\/[^\s"']+)/g, '[local-path-redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/(api[_-]?key|token|password|secret)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]');
}

export function validateAdapterResult(value: unknown): TaskResult {
  requireProtocol(typeof value === 'object' && value !== null && !Array.isArray(value), 'INVALID_REQUEST', 'adapter output must be an object');
  const result = value as Record<string, unknown>;
  if (typeof result.answer !== 'string' || result.answer.length === 0 || result.answer.length > 65_536) throw new MeshProtocolError('INVALID_REQUEST', 'adapter answer is invalid');
  if (!Array.isArray(result.references) || result.references.length > 100) throw new MeshProtocolError('INVALID_REQUEST', 'adapter references are invalid');
  const rawReferences: readonly unknown[] = result.references;
  const references = rawReferences.map((reference: unknown) => {
    requireProtocol(typeof reference === 'object' && reference !== null && !Array.isArray(reference), 'INVALID_REQUEST', 'adapter reference is invalid');
    const referenceRecord = reference as Record<string, unknown>;
    if (typeof referenceRecord.path !== 'string' || referenceRecord.path.length === 0 || referenceRecord.path.length > 512) throw new MeshProtocolError('INVALID_REQUEST', 'adapter reference path is invalid');
    const path = referenceRecord.path;
    const normalized = normalize(path);
    requireProtocol(!isAbsolute(path) && normalized !== '..' && !normalized.startsWith(`..${normalized.includes('\\') ? '\\' : '/'}`), 'INVALID_REQUEST', 'adapter reference escapes the repository');
    const line = referenceRecord.line;
    if (line !== undefined && (typeof line !== 'number' || !Number.isInteger(line) || line <= 0)) throw new MeshProtocolError('INVALID_REQUEST', 'adapter reference line is invalid');
    return line === undefined ? { path: normalized } : { path: normalized, line };
  });
  return { answer: redact(result.answer), references };
}

export class DisabledAdapter implements ReadOnlyAdapter {
  public async execute(_context: AdapterContext, _signal: AbortSignal): Promise<TaskResult> {
    throw new MeshProtocolError('ADAPTER_DISABLED', 'no model or command adapter is enabled on this device');
  }
}

export class SyntheticReadAdapter implements ReadOnlyAdapter {
  public async execute(context: AdapterContext, signal: AbortSignal): Promise<TaskResult> {
    if (signal.aborted) throw new MeshProtocolError('TASK_STATE', 'task was cancelled');
    return validateAdapterResult({
      answer: `Synthetic read-only adapter accepted the question for repository ${context.repository.alias}: ${context.prompt}`,
      references: [],
    });
  }
}
