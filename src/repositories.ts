import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { pathLabel, RepositoryPolicy, type RepositoryPath, type RepositoryRule } from './runtime/repository.ts';

function readRules(config: Record<string, unknown>, configurationPath: string): RepositoryRule[] {
  if (!Array.isArray(config.repositories)) throw new Error('Daemon repositories must be an array');
  return config.repositories.map((value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid repository rule');
    const entry = value as Record<string, unknown>;
    if (typeof entry.alias !== 'string' || !Array.isArray(entry.allowedUsernames) || !entry.allowedUsernames.every((u: unknown) => typeof u === 'string')) throw new Error('Invalid repository rule');
    if (entry.root !== undefined && entry.paths !== undefined) throw new Error('Use either root or paths');
    const legacyRoot = entry.root;
    let paths: RepositoryPath[];
    if (legacyRoot !== undefined) {
      if (typeof legacyRoot !== 'string') throw new Error('Invalid legacy repository root');
      paths = [{ name: pathLabel(legacyRoot), path: legacyRoot }];
    } else {
      if (!Array.isArray(entry.paths)) throw new Error('Repository paths must be an array');
      paths = entry.paths.map((item: unknown) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error('Invalid repository path');
        const path = item as Record<string, unknown>;
        if (typeof path.name !== 'string' || typeof path.path !== 'string' || (path.description !== undefined && typeof path.description !== 'string')) throw new Error('Invalid repository path');
        return { name: path.name, path: path.path, ...(typeof path.description === 'string' ? { description: path.description } : {}) };
      });
    }
    if (entry.access !== undefined && entry.access !== 'read-only') throw new Error('Repository access must be read-only');
    if (entry.displayName !== undefined && typeof entry.displayName !== 'string' || entry.description !== undefined && typeof entry.description !== 'string') throw new Error('Invalid repository metadata');
    return { alias: entry.alias, paths: paths.map((path) => ({ ...path, path: isAbsolute(path.path) ? path.path : resolve(dirname(configurationPath), path.path) })), allowedUsernames: entry.allowedUsernames as string[], ...(typeof entry.displayName === 'string' ? { displayName: entry.displayName } : {}), ...(typeof entry.description === 'string' ? { description: entry.description } : {}), access: 'read-only' as const };
  });
}

export function manageRepositories(configurationPath: string, args: readonly string[]): void {
  const [command, ...rest] = args;
  const value: unknown = JSON.parse(readFileSync(configurationPath, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Daemon configuration must be an object');
  const config = value as Record<string, unknown>;
  const repositories = readRules(config, configurationPath);
  if (command === 'list' && rest.length === 0) {
    console.log(JSON.stringify(repositories, undefined, 2));
    return;
  }
  if (command === 'remove' && rest.length <= 1) {
    const cwd = realpathSync(process.cwd());
    const matches = repositories.filter((entry) => rest[0] === undefined ? entry.paths?.some((path) => path.path === cwd) : entry.alias === rest[0]);
    if (matches.length !== 1) throw new Error('Repository not found or ambiguous; specify its alias');
    config.repositories = repositories.filter((entry) => entry !== matches[0]);
    writeFileSync(configurationPath, JSON.stringify(config, undefined, 2) + '\n', { mode: 0o600 });
    console.log(`Removed repository ${matches[0]!.alias}. Restart the daemon to apply changes.`);
    return;
  }
  if (command !== 'add') throw new Error('Usage: orangemesh repo add [path] [--path path] [--path-name label] [--name alias] [--display-name name] [--description text] [--allow username] | repo list | repo remove [alias]');
  const paths: string[] = []; const names: string[] = []; const allowed: string[] = [];
  let alias: string | undefined; let displayName: string | undefined; let description: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--path' || arg === '--path-name' || arg === '--name' || arg === '--display-name' || arg === '--description' || arg === '--allow') {
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--path') paths.push(next);
      else if (arg === '--path-name') names.push(next);
      else if (arg === '--name') alias = next;
      else if (arg === '--display-name') displayName = next;
      else if (arg === '--description') description = next;
      else allowed.push(next);
    } else if (arg !== undefined && !arg.startsWith('-')) paths.push(arg);
    else throw new Error(`Unexpected argument: ${String(arg)}`);
  }
  if (paths.length === 0) paths.push(process.cwd());
  if (names.length > 0 && names.length !== paths.length) throw new Error('Provide one --path-name for each path');
  const entries = paths.map((path, index) => ({ name: names[index] ?? pathLabel(path), path: realpathSync(resolve(path)) }));
  const name = alias ?? pathLabel(basename(entries[0]!.path));
  if (allowed.length === 0 && typeof config.peerUsername === 'string' && config.peerUsername.length > 0) allowed.push(config.peerUsername);
  if (allowed.length === 0 || !allowed.every((username) => /^[A-Za-z0-9._:-]{1,128}$/.test(username))) throw new Error('Specify an authorized peer with --allow username, or configure a paired peer first');
  const rule: RepositoryRule = { alias: name, paths: entries, access: 'read-only', allowedUsernames: [...new Set(allowed)], ...(displayName === undefined ? {} : { displayName }), ...(description === undefined ? {} : { description }) };
  new RepositoryPolicy([...repositories, rule]);
  const newPaths = new Set(entries.map((entry) => entry.path));
  if (repositories.some((existing) => existing.paths?.some((entry) => newPaths.has(realpathSync(entry.path))))) throw new Error('Repository path is already registered');
  config.repositories = [...repositories, rule];
  writeFileSync(configurationPath, JSON.stringify(config, undefined, 2) + '\n', { mode: 0o600 });
  console.log(`Added repository ${name} for ${[...new Set(allowed)].join(', ')}. Restart the daemon to apply changes.`);
}

export async function interactiveRepositoryArguments(ask: (question: string) => Promise<string>): Promise<string[]> {
  const alias = await ask('Project alias: ');
  const displayName = await ask('Display name: ');
  const description = await ask('Description: ');
  const args = ['add', '--name', alias, '--display-name', displayName, '--description', description];
  do {
    const label = await ask('Path label: ');
    const path = await ask('Directory path: ');
    args.push('--path', path, '--path-name', label);
  } while ((await ask('Add another path? [y/N]: ')).toLowerCase() === 'y');
  const users = (await ask('Allowed peer usernames (comma-separated): ')).split(',').map((name) => name.trim()).filter(Boolean);
  for (const user of users) args.push('--allow', user);
  return args;
}
