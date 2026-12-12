import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { MeshProtocolError, requireProtocol } from '../mesh/protocol.ts';
import type { TaskActor } from './tasks.ts';

export interface RepositoryRule {
  readonly alias: string;
  readonly root: string;
  readonly allowedUsernames: readonly string[];
  readonly description?: string;
}

export interface AuthorizedRepository {
  readonly alias: string;
  readonly root: string;
  readonly description?: string;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

export class RepositoryPolicy {
  private readonly rules = new Map<string, AuthorizedRepository & { readonly allowedUsernames: ReadonlySet<string> }>();

  public constructor(rules: readonly RepositoryRule[]) {
    requireProtocol(rules.length <= 100, 'LIMIT_EXCEEDED', 'too many repositories');
    for (const rule of rules) {
      requireProtocol(rule.description === undefined || (rule.description.length <= 500 && !/[\u0000-\u001f\u007f]/.test(rule.description)), 'INVALID_REQUEST', 'repository description is invalid');
      requireProtocol(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(rule.alias), 'INVALID_REQUEST', 'repository alias is invalid');
      requireProtocol(isAbsolute(rule.root), 'REPOSITORY_DENIED', `repository ${rule.alias} must use an absolute path`);
      requireProtocol(!this.rules.has(rule.alias), 'CONFLICT', `repository alias ${rule.alias} is duplicated`);
      let root: string;
      try {
        root = realpathSync(rule.root);
      } catch {
        throw new MeshProtocolError('REPOSITORY_DENIED', `repository ${rule.alias} was not found`);
      }
      requireProtocol(lstatSync(root).isDirectory(), 'REPOSITORY_DENIED', `repository ${rule.alias} is not a directory`);
      const allowedUsernames = new Set(rule.allowedUsernames);
      requireProtocol(allowedUsernames.size > 0, 'REPOSITORY_DENIED', `repository ${rule.alias} has no allowed users`);
      this.rules.set(rule.alias, { alias: rule.alias, root, allowedUsernames, ...(rule.description === undefined ? {} : { description: rule.description }) });
    }
  }

  public availableTo(actor: TaskActor): readonly { alias: string; description: string }[] {
    return [...this.rules.values()].filter((rule) => rule.allowedUsernames.has(actor.username))
      .map((rule) => ({ alias: rule.alias, description: rule.description ?? '' }));
  }

  public authorize(actor: TaskActor, alias: string, operation: 'read'): AuthorizedRepository {
    const rule = this.rules.get(alias);
    if (rule === undefined) throw new MeshProtocolError('REPOSITORY_DENIED', 'repository is not configured');
    requireProtocol(operation === 'read', 'REPOSITORY_DENIED', 'only read operations are supported');
    requireProtocol(rule.allowedUsernames.has(actor.username), 'REPOSITORY_DENIED', 'user is not authorized for this repository');
    return { alias: rule.alias, root: rule.root };
  }

  public resolveReadPath(repository: AuthorizedRepository, relativePath: string): string {
    requireProtocol(relativePath.length > 0 && relativePath.length <= 512, 'REPOSITORY_DENIED', 'repository path is invalid');
    requireProtocol(!isAbsolute(relativePath), 'REPOSITORY_DENIED', 'absolute repository paths are not accepted');
    const candidate = resolve(repository.root, relativePath);
    requireProtocol(isWithinRoot(repository.root, candidate), 'REPOSITORY_DENIED', 'repository path escapes the configured root');
    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch {
      throw new MeshProtocolError('NOT_FOUND', 'repository path was not found');
    }
    requireProtocol(isWithinRoot(repository.root, realCandidate), 'REPOSITORY_DENIED', 'repository symlink escapes the configured root');
    return realCandidate;
  }
}
