import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep, parse, basename } from 'node:path';
import { homedir } from 'node:os';
import { MeshProtocolError, requireProtocol } from '../mesh/protocol.ts';
import type { TaskActor } from './tasks.ts';

export interface RepositoryPath { readonly name: string; readonly path: string; readonly description?: string }
export interface RepositoryRule {
  readonly alias: string;
  readonly root?: string;
  readonly paths?: readonly RepositoryPath[];
  readonly displayName?: string;
  readonly description?: string;
  readonly access?: 'read-only';
  readonly allowedUsernames: readonly string[];
}
export interface AuthorizedRepository {
  readonly alias: string;
  readonly root: string;
  readonly paths: readonly RepositoryPath[];
  readonly displayName?: string;
  readonly description?: string;
}

export function pathLabel(value: string): string {
  return basename(value).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64) || 'root';
}
function isWithinRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
function validLabel(value: string): boolean { return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value); }
function validText(value: string | undefined, max: number): boolean { return value === undefined || (value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)); }

export class RepositoryPolicy {
  private readonly rules = new Map<string, AuthorizedRepository & { readonly allowedUsernames: ReadonlySet<string> }>();
  public constructor(rules: readonly RepositoryRule[]) {
    requireProtocol(rules.length <= 100, 'LIMIT_EXCEEDED', 'too many repositories');
    for (const rule of rules) {
      requireProtocol(validLabel(rule.alias) && validText(rule.description, 500) && validText(rule.displayName, 128), 'INVALID_REQUEST', 'repository metadata is invalid');
      requireProtocol(rule.access === undefined || rule.access === 'read-only', 'REPOSITORY_DENIED', 'repository access must be read-only');
      requireProtocol(!this.rules.has(rule.alias), 'CONFLICT', `repository ${rule.alias} is duplicated`);
      requireProtocol(!(rule.root !== undefined && rule.paths !== undefined), 'INVALID_REQUEST', 'use either root or paths');
      const entries = rule.paths ?? (rule.root === undefined ? [] : [{ name: pathLabel(rule.root), path: rule.root }]);
      requireProtocol(entries.length > 0 && entries.length <= 16, 'INVALID_REQUEST', 'repository must have 1 to 16 paths');
      const paths: RepositoryPath[] = [];
      for (const entry of entries) {
        requireProtocol(validLabel(entry.name) && validText(entry.description, 500) && isAbsolute(entry.path), 'INVALID_REQUEST', 'repository path metadata is invalid');
        let root: string;
        try { root = realpathSync(entry.path); } catch { throw new MeshProtocolError('REPOSITORY_DENIED', `repository ${rule.alias} path was not found`); }
        requireProtocol(lstatSync(root).isDirectory() && root !== parse(root).root && root !== realpathSync(homedir()), 'REPOSITORY_DENIED', 'repository path must be a bounded directory');
        requireProtocol(!paths.some((existing) => existing.name === entry.name || isWithinRoot(existing.path, root) || isWithinRoot(root, existing.path)) && ![...this.rules.values()].some((rule) => rule.paths.some((existing) => isWithinRoot(existing.path, root) || isWithinRoot(root, existing.path))), 'CONFLICT', 'repository paths are duplicate or overlap');
        paths.push({ name: entry.name, path: root, ...(entry.description === undefined ? {} : { description: entry.description }) });
      }
      const allowedUsernames = new Set(rule.allowedUsernames);
      requireProtocol(allowedUsernames.size > 0, 'REPOSITORY_DENIED', `repository ${rule.alias} has no allowed users`);
      this.rules.set(rule.alias, { alias: rule.alias, root: paths[0]!.path, paths, allowedUsernames, ...(rule.displayName === undefined ? {} : { displayName: rule.displayName }), ...(rule.description === undefined ? {} : { description: rule.description }) });
    }
  }
  public availableTo(actor: TaskActor): readonly { alias: string; displayName?: string; description: string; paths: readonly { name: string; description?: string }[] }[] {
    return [...this.rules.values()].filter((rule) => rule.allowedUsernames.has(actor.username)).map((rule) => ({ alias: rule.alias, ...(rule.displayName === undefined ? {} : { displayName: rule.displayName }), description: rule.description ?? '', paths: rule.paths.map(({ name, description }) => ({ name, ...(description === undefined ? {} : { description }) })) }));
  }
  public authorize(actor: TaskActor, alias: string, operation: 'read'): AuthorizedRepository {
    const rule = this.rules.get(alias);
    if (rule === undefined) throw new MeshProtocolError('REPOSITORY_DENIED', 'repository is not configured');
    requireProtocol(operation === 'read' && rule.allowedUsernames.has(actor.username), 'REPOSITORY_DENIED', 'user is not authorized for this repository');
    return { alias: rule.alias, root: rule.root, paths: rule.paths, ...(rule.displayName === undefined ? {} : { displayName: rule.displayName }) };
  }
  public resolveReadPath(repository: AuthorizedRepository, relativePath: string, pathName?: string): string {
    requireProtocol(relativePath.length > 0 && relativePath.length <= 512 && !isAbsolute(relativePath), 'REPOSITORY_DENIED', 'repository path is invalid');
    requireProtocol(pathName !== undefined || repository.paths.length === 1, 'REPOSITORY_DENIED', 'path name is required for a multi-path repository');
    const entry = pathName === undefined ? repository.paths[0] : repository.paths.find((item) => item.name === pathName);
    if (entry === undefined) throw new MeshProtocolError('REPOSITORY_DENIED', 'path is not configured');
    const candidate = resolve(entry.path, relativePath);
    requireProtocol(isWithinRoot(entry.path, candidate), 'REPOSITORY_DENIED', 'repository path escapes the configured root');
    let realCandidate: string;
    try { realCandidate = realpathSync(candidate); } catch { throw new MeshProtocolError('NOT_FOUND', 'repository path was not found'); }
    requireProtocol(isWithinRoot(entry.path, realCandidate), 'REPOSITORY_DENIED', 'repository symlink escapes the configured root');
    return realCandidate;
  }
}
