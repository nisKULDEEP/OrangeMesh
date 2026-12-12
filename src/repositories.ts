import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

export function manageRepositories(configurationPath: string, args: readonly string[]): void {
  const [command, ...rest] = args;
  const value: unknown = JSON.parse(readFileSync(configurationPath, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Daemon configuration must be an object');
  const config = value as Record<string, unknown>;
  if (!Array.isArray(config.repositories) || !config.repositories.every((entry: unknown) => typeof entry === 'object' && entry !== null && !Array.isArray(entry))) throw new Error('Daemon repositories must be an array of objects');
  const repositories = config.repositories as Record<string, unknown>[];
  if (command === 'list' && rest.length === 0) {
    console.log(JSON.stringify(repositories, undefined, 2));
    return;
  }
  if (command === 'remove' && rest.length <= 1) {
    const argument = rest[0];
    const cwd = realpathSync(process.cwd());
    const matches = repositories.filter((entry) => argument === undefined ? typeof entry.root === 'string' && resolve(entry.root) === cwd : entry.alias === argument);
    if (matches.length !== 1) throw new Error('Repository not found or ambiguous; specify its alias');
    config.repositories = repositories.filter((entry) => entry !== matches[0]);
    writeFileSync(configurationPath, JSON.stringify(config, undefined, 2) + '\n', { mode: 0o600 });
    console.log(`Removed repository ${String(matches[0]?.alias)}. Restart the daemon to apply changes.`);
    return;
  }
  if (command !== 'add') throw new Error('Usage: orangemesh repo add [path] [--name alias] [--description text] [--allow username] | repo list | repo remove [alias]');
  let path: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  const allowed: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--name' || arg === '--description' || arg === '--allow') {
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--name') name = next;
      else if (arg === '--description') description = next;
      else allowed.push(next);
    } else if (arg !== undefined && !arg.startsWith('-') && path === undefined) path = arg;
    else throw new Error(`Unexpected argument: ${String(arg)}`);
  }
  const root = realpathSync(resolve(path ?? process.cwd()));
  if (!lstatSync(root).isDirectory()) throw new Error('Repository path must be a directory');
  const alias = name ?? basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(alias)) throw new Error('Repository alias must start with a lowercase letter or digit and contain only lowercase letters, digits, dots, underscores, and hyphens');
  if (description !== undefined && (description.trim() === '' || description.length > 500 || /[\u0000-\u001f\u007f]/.test(description))) throw new Error('Description must be 1–500 characters on one line');
  if (repositories.some((entry) => entry.alias === alias || entry.root === root)) throw new Error('Repository alias or path is already registered');
  if (allowed.length === 0 && typeof config.peerUsername === 'string' && config.peerUsername.length > 0) allowed.push(config.peerUsername);
  if (allowed.length === 0 || !allowed.every((username) => /^[A-Za-z0-9._:-]{1,128}$/.test(username))) throw new Error('Specify an authorized peer with --allow username, or configure a paired peer first');
  if (repositories.length >= 100) throw new Error('At most 100 repositories may be registered');
  config.repositories = [...repositories, { alias, root, ...(description === undefined ? {} : { description: description.trim() }), allowedUsernames: [...new Set(allowed)] }];
  writeFileSync(configurationPath, JSON.stringify(config, undefined, 2) + '\n', { mode: 0o600 });
  console.log(`Added repository ${alias} for ${[...new Set(allowed)].join(', ')}. Restart the daemon to apply changes.`);
}
