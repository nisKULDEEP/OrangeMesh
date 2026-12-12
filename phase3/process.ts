import { lstatSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { MeshProtocolError, requireProtocol } from '../phase1/protocol.ts';
import type { AdapterContext, ReadOnlyAdapter } from './adapter.ts';
import { validateAdapterResult } from './adapter.ts';
import type { TaskResult } from '../phase2/tasks.ts';

export interface LocalProcessAdapterOptions {
  readonly controlsVerified: boolean;
  readonly executable: string;
  readonly fixedArguments: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 65_536;

function boundedOutput(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new MeshProtocolError('LIMIT_EXCEEDED', 'adapter output is too large');
  return value;
}

function terminate(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  child.kill('SIGTERM');
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, shell: false });
    killer.unref();
  }
}

export class LocalProcessAdapter implements ReadOnlyAdapter {
  private readonly executable: string;
  private readonly fixedArguments: readonly string[];
  private readonly environment: Readonly<Record<string, string>>;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  public constructor(options: LocalProcessAdapterOptions) {
    requireProtocol(options.controlsVerified, 'ADAPTER_DISABLED', 'process adapter controls have not been verified');
    requireProtocol(isAbsolute(options.executable), 'INVALID_REQUEST', 'adapter executable must be absolute');
    requireProtocol(options.executable.length > 0, 'INVALID_REQUEST', 'adapter executable is required');
    let executable: string;
    try { executable = realpathSync(options.executable); } catch { throw new MeshProtocolError('INVALID_REQUEST', 'adapter executable was not found'); }
    requireProtocol(lstatSync(executable).isFile(), 'INVALID_REQUEST', 'adapter executable must be a file');
    requireProtocol(options.fixedArguments.every((argument) => argument.length <= 4096), 'INVALID_REQUEST', 'adapter argument is too large');
    const timeoutMs = options.timeoutMs ?? 120_000;
    const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    requireProtocol(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= MAX_TIMEOUT_MS, 'INVALID_REQUEST', 'adapter timeout is invalid');
    requireProtocol(Number.isInteger(maxOutputBytes) && maxOutputBytes >= 1024 && maxOutputBytes <= MAX_OUTPUT_BYTES, 'INVALID_REQUEST', 'adapter output limit is invalid');
    this.executable = executable;
    this.fixedArguments = [...options.fixedArguments];
    this.environment = { ...(options.environment ?? {}) };
    this.timeoutMs = timeoutMs;
    this.maxOutputBytes = maxOutputBytes;
  }

  public execute(context: AdapterContext, signal: AbortSignal): Promise<TaskResult> {
    if (signal.aborted) return Promise.reject(new MeshProtocolError('TASK_STATE', 'task was cancelled'));
    return new Promise<TaskResult>((resolve, reject) => {
      const child = spawn(this.executable, this.fixedArguments, {
        cwd: context.repository.root,
        env: this.environment,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let output = '';
      let settled = false;
      const finish = (error: Error | undefined, result?: TaskResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else if (result !== undefined) resolve(result);
        else reject(new MeshProtocolError('INTERNAL_ERROR', 'adapter process did not return a result'));
      };
      const onAbort = (): void => {
        terminate(child);
        finish(new MeshProtocolError('TASK_STATE', 'task was cancelled'));
      };
      const timer = setTimeout(() => {
        terminate(child);
        finish(new MeshProtocolError('DEADLINE_EXCEEDED', 'adapter process exceeded its deadline'));
      }, this.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        try { output = boundedOutput(output + chunk, this.maxOutputBytes); } catch (error) { terminate(child); finish(error instanceof Error ? error : new MeshProtocolError('LIMIT_EXCEEDED', 'adapter output is too large')); }
      });
      child.once('error', (error: Error) => finish(new MeshProtocolError('UNAVAILABLE', `adapter process failed to start: ${error.message}`, true)));
      child.once('close', (code: number | null) => {
        if (settled) return;
        if (code !== 0) { finish(new MeshProtocolError('INTERNAL_ERROR', `adapter process exited with code ${String(code)}`)); return; }
        try {
          const parsed: unknown = JSON.parse(output);
          finish(undefined, validateAdapterResult(parsed));
        } catch (error) {
          finish(error instanceof MeshProtocolError ? error : new MeshProtocolError('INVALID_REQUEST', 'adapter output is not valid JSON'));
        }
      });
      child.stdin?.end(JSON.stringify({ prompt: context.prompt }) + '\n');
    });
  }
}
