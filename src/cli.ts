#!/usr/bin/env node
import { homedir, hostname, networkInterfaces } from 'node:os';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { initializeProbeConfiguration } from './network/initialize.ts';
import { isNonPublicIPv4Address, loadProbeConfiguration } from './network/network.ts';
import { createProbeServer, requestPeerHealth } from './network/transport.ts';
import { createIdentityForUsername } from './mesh/config.ts';
import { createEnrollment, loadDeviceIdentity } from './mesh/identity.ts';
import { loadMcpRuntime } from './runtime/config.ts';
import { McpStdioServer } from './runtime/mcp.ts';
import { applyJoinBundle, createPairBundles, createPairInvitationFile, runJoinRequestInteractive, runPairAcceptInteractive } from './onboarding.ts';
import { createIssuerKeyPair } from './mesh/identity.ts';
import { interactiveRepositoryArguments, manageRepositories } from './repositories.ts';
import { inspectRoute } from './network/route.ts';
import { publicAgentMessage } from './runtime/agent.ts';

const usage = [
  'Usage:',
  '  Network diagnostics:',
  '  orangemesh init [config.json]',
  '  orangemesh probe interfaces',
  '  orangemesh probe listen [config.json]',
  '  orangemesh probe ping [config.json]',
  '  orangemesh route check [transport.json]',
  '  OrangeMesh onboarding and operations:',
  '  orangemesh identity generate [username] [identity.json]',
  '  orangemesh identity enroll [identity.json] [issuer-key.pem] [enrollment.json]',
  '  orangemesh identity issuer-generate [issuer-key.pem] [issuer-public.pem]',
  '  orangemesh join request',
  '  orangemesh join apply [bundle.json] [orangemesh-directory]',
  '  orangemesh pair invite [orangemesh-directory]',
  '  orangemesh pair accept [peer-invite.json] [orangemesh-directory]',
  '  orangemesh pair create [request-a.json] [request-b.json] [issuer-key.pem] [issuer-public.pem] [output-directory]',
  '  orangemesh agent register [name] [executable] --verified',
  '  orangemesh agent register-synthetic [name]',
  '  orangemesh agent providers',
  '  orangemesh agent use [cursor|codex|claude|copilot] [workspace]',
  '  orangemesh agent use-command [name] [executable] [workspace] [text|json|codex-jsonl] --verified [args...]',
  '  orangemesh agent disable',
  '  orangemesh repo add [path] [--path path] [--path-name label] [--name alias] [--display-name name] [--description text] [--allow username]',
  '  orangemesh repo add --interactive',
  '  orangemesh repo list',
  '  orangemesh repo remove [alias]',
  '  orangemesh peer ask [username] [prompt]',
  '  orangemesh logs [--tail N]',
  '  orangemesh messages [--limit N] [--content]',
  '  orangemesh blocks',
  '  orangemesh block [username] [deviceId]',
  '  orangemesh unblock [username] [deviceId]',
  '  orangemesh daemon',
  '  orangemesh mcp',
  '  (legacy explicit daemon.json paths remain accepted where supported)',
].join('\n');

function getConfigurationPath(configurationArgument?: string): string {
  return configurationArgument === undefined
    ? join(homedir(), '.orangemesh', 'config.json')
    : resolve(configurationArgument);
}

function getDaemonConfigurationPath(configurationArgument?: string): string {
  return configurationArgument === undefined
    ? join(homedir(), '.orangemesh', 'daemon.json')
    : resolve(configurationArgument);
}

type PeerBlockEntry = { readonly username: string; readonly deviceId?: string };

function readJsonObject(path: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch (error: unknown) { throw new Error(`Unable to read ${path}: ${String(error)}`); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`Configuration at ${path} must be an object`);
  return value as Record<string, unknown>;
}

function peerBlockEntry(username: string, deviceId?: string): PeerBlockEntry {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(username)) throw new Error('Username is invalid');
  if (deviceId !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(deviceId)) throw new Error('Device ID is invalid');
  return { username, ...(deviceId === undefined ? {} : { deviceId }) };
}

function updatePeerBlocks(configurationPath: string, action: 'block' | 'unblock', username: string, deviceId?: string): void {
  const path = resolve(configurationPath);
  const configuration = readJsonObject(path);
  const requested = peerBlockEntry(username, deviceId);
  const existing = configuration.blockedPeers;
  if (existing !== undefined && (!Array.isArray(existing) || !existing.every((entry) => typeof entry === 'object' && entry !== null && !Array.isArray(entry)))) throw new Error('blockedPeers in configuration is invalid');
  const blocks = (existing as PeerBlockEntry[] | undefined) ?? [];
  const matches = (entry: PeerBlockEntry): boolean => entry.username === requested.username && (requested.deviceId === undefined || entry.deviceId === requested.deviceId);
  const updated = action === 'block'
    ? [...blocks.filter((entry) => !matches(entry)), requested]
    : blocks.filter((entry) => !matches(entry));
  writeFileSync(path, JSON.stringify({ ...configuration, blockedPeers: updated }, undefined, 2) + '\n', { mode: 0o600 });
  console.log(action === 'block' ? `Blocked peer ${username}${deviceId === undefined ? '' : ` (${deviceId})`}. Restart the daemon to apply it.` : `Unblocked peer ${username}${deviceId === undefined ? '' : ` (${deviceId})`}. Restart the daemon to apply it.`);
}

function listPeerBlocks(configurationPath: string): void {
  const configuration = readJsonObject(resolve(configurationPath));
  const blocks = Array.isArray(configuration.blockedPeers) ? configuration.blockedPeers : [];
  console.log(JSON.stringify(blocks, undefined, 2));
}

function redactLogLine(line: string): string {
  return line
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/(token|password|secret|api[_-]?key)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]');
}

function printLogs(configurationPath: string, tailCount: number): void {
  const directory = resolve(configurationPath, '..');
  const files = readdirSync(directory).filter((name) => name.toLowerCase().endsWith('.log')).sort();
  if (files.length === 0) { console.log(`No .log files found in ${directory}`); return; }
  for (const name of files) {
    const path = join(directory, name);
    const lines = readFileSync(path, 'utf8').split(/\r?\n/u).filter((line) => line.length > 0);
    console.log(`===== ${name} =====`);
    for (const line of lines.slice(-tailCount)) console.log(redactLogLine(line));
  }
}

function messageStorePath(configurationPath: string): string {
  const agentPath = join(resolve(configurationPath, '..'), 'agent.json');
  if (!existsSync(agentPath)) return join(resolve(configurationPath, '..'), 'agent-messages.db');
  const agent = readJsonObject(agentPath);
  return agent.messageStoreFile === undefined ? join(resolve(configurationPath, '..'), 'agent-messages.db') : resolve(agentPath, '..', String(agent.messageStoreFile));
}

function printMessages(configurationPath: string, limit: number, includeContent: boolean): void {
  const path = messageStorePath(configurationPath);
  if (!existsSync(path)) { console.log(`No agent message store found at ${path}`); return; }
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = database.prepare('SELECT request_id, requester_username, requester_device_id, capability, state, created_at, updated_at, error_code, prompt, result_json FROM agent_messages ORDER BY created_at DESC LIMIT ?').all(limit) as readonly Record<string, unknown>[];
    const messages = rows.map((row) => ({
      requestId: row.request_id,
      requester: { username: row.requester_username, deviceId: row.requester_device_id },
      capability: row.capability,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.error_code === null ? {} : { errorCode: row.error_code }),
      ...(includeContent ? { prompt: row.prompt, result: row.result_json === null ? undefined : JSON.parse(String(row.result_json)) } : {}),
    }));
    console.log(JSON.stringify(messages, undefined, 2));
  } finally { database.close(); }
}

function agentConfigurationPath(configurationPath: string): string {
  return join(resolve(configurationPath, '..'), 'agent.json');
}

function writeAgentConfiguration(configurationPath: string, value: unknown, replace = false): void {
  const path = agentConfigurationPath(configurationPath);
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, undefined, 2) + '\n', { flag: replace ? 'w' : 'wx', mode: 0o600 });
  console.log(`Saved local agent connector configuration to ${path}`);
}

type SelectableProvider = 'cursor' | 'codex' | 'claude' | 'copilot';

interface ProviderPreset {
  readonly provider: SelectableProvider;
  readonly executableNames: readonly string[];
  readonly arguments: readonly string[];
  readonly outputFormat: 'text' | 'json' | 'codex-jsonl';
}

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { provider: 'cursor', executableNames: ['cursor-agent', 'cursor-agent.cmd', 'cursor-agent.exe', 'agent', 'agent.cmd', 'agent.exe'], arguments: ['-p', '--output-format', 'json', '--mode', 'ask', '{prompt}'], outputFormat: 'json' },
  { provider: 'codex', executableNames: ['codex', 'codex.cmd', 'codex.exe'], arguments: ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--config', 'approval_policy="never"', '{prompt}'], outputFormat: 'codex-jsonl' },
  { provider: 'claude', executableNames: ['claude', 'claude.cmd', 'claude.exe'], arguments: ['--bare', '-p', '{prompt}', '--output-format', 'json', '--allowedTools', 'Read'], outputFormat: 'json' },
  { provider: 'copilot', executableNames: ['copilot', 'copilot.cmd', 'copilot.exe'], arguments: ['-sp', '{prompt}'], outputFormat: 'text' },
];

function findExecutable(names: readonly string[]): string | undefined {
  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) {
    for (const name of names) {
      const candidate = join(entry, name);
      try {
        accessSync(candidate, constants.F_OK);
        if (lstatSync(candidate).isFile()) return realpathSync(candidate);
      } catch { /* Try the next PATH candidate. */ }
    }
  }
  return undefined;
}

function providerConfiguration(provider: SelectableProvider, workspaceArgument?: string): Record<string, unknown> {
  const preset = PROVIDER_PRESETS.find((candidate) => candidate.provider === provider);
  if (preset === undefined) throw new Error(`Unsupported provider: ${provider}`);
  const executable = findExecutable(preset.executableNames);
  if (executable === undefined) throw new Error(`${provider} was not found on PATH; install it or use agent use-command with an absolute executable path`);
  const workspace = resolve(workspaceArgument ?? process.cwd());
  return {
    messageStoreFile: 'agent-messages.db',
    connector: {
      name: provider,
      type: 'provider',
      provider,
      capabilities: ['question', 'work-context'],
      executable: executable,
      arguments: preset.arguments,
      outputFormat: preset.outputFormat,
      workingDirectory: workspace,
      inheritEnvironment: true,
      controlsVerified: true,
    },
  };
}

function listProviders(): void {
  console.log(JSON.stringify(PROVIDER_PRESETS.map((preset) => ({ provider: preset.provider, executable: findExecutable(preset.executableNames) ?? null, available: findExecutable(preset.executableNames) !== undefined })), undefined, 2));
}

function customProviderConfiguration(name: string, executableArgument: string, workspaceArgument: string, outputFormatArgument: string, fixedArguments: readonly string[]): Record<string, unknown> {
  if (outputFormatArgument !== 'text' && outputFormatArgument !== 'json' && outputFormatArgument !== 'codex-jsonl') throw new Error('Provider output format must be text, json, or codex-jsonl');
  if (fixedArguments.filter((argument) => argument === '{prompt}').length !== 1) throw new Error('Provider arguments must contain exactly one {prompt} placeholder');
  return {
    messageStoreFile: 'agent-messages.db',
    connector: {
      name,
      type: 'provider',
      provider: 'custom',
      capabilities: ['question', 'work-context'],
      executable: resolve(executableArgument),
      arguments: fixedArguments,
      outputFormat: outputFormatArgument,
      workingDirectory: resolve(workspaceArgument),
      inheritEnvironment: true,
      controlsVerified: true,
    },
  };
}

function listNetworkInterfaces(): void {
  for (const [interfaceName, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && isNonPublicIPv4Address(address.address)) {
        console.log(`${interfaceName}\t${address.address}`);
      }
    }
  }
}

async function runInteractiveSetup(configurationPath: string): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const setupAnswers = input[Symbol.asyncIterator]();
  try {
    await initializeProbeConfiguration(configurationPath, async (question: string): Promise<string> => {
      process.stdout.write(question);
      const nextAnswer: IteratorResult<string> = await setupAnswers.next();
      if (nextAnswer.done) {
        throw new Error('Setup ended before all answers were supplied');
      }
      return nextAnswer.value;
    }, hostname());
    console.log(`Saved OrangeMesh configuration to ${configurationPath}`);
    console.log('Add the certificate files and verified peer fingerprint alongside it before running the probe.');
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`Configuration already exists at ${configurationPath}`);
    }
    throw error;
  } finally {
    input.close();
  }
}

async function runProbeCommand(argumentsList: readonly string[]): Promise<void> {
  const [command, configurationArgument, ...extraArguments] = argumentsList;
  if (command === 'interfaces' && configurationArgument === undefined) {
    listNetworkInterfaces();
    return;
  }
  if ((command !== 'listen' && command !== 'ping') || extraArguments.length > 0) {
    throw new Error(usage);
  }
  const configuration = loadProbeConfiguration(getConfigurationPath(configurationArgument));
  if (command === 'ping') {
    await requestPeerHealth(configuration);
    console.log('Authenticated probe health response received');
    return;
  }
  const server = createProbeServer(configuration);
  server.on('error', (error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.on('close', () => console.log('Probe listener stopped'));
  server.listen(configuration.port, configuration.localAddress, () => {
    console.log(`Probe listener at ${configuration.localAddress}:${configuration.port}`);
  });
}

async function runOrangeMeshCli(argumentsList: readonly string[]): Promise<void> {
  const [command, ...commandArguments] = argumentsList;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }
  if (command === 'init' && commandArguments.length <= 1) {
    await runInteractiveSetup(getConfigurationPath(commandArguments[0]));
    return;
  }
  if (command === 'probe') {
    await runProbeCommand(commandArguments);
    return;
  }
  if (command === 'route' && commandArguments[0] === 'check' && commandArguments.length <= 2) {
    const path = commandArguments[1] === undefined ? join(homedir(), '.orangemesh', 'transport.json') : resolve(commandArguments[1]);
    console.log(JSON.stringify(inspectRoute(loadProbeConfiguration(path)), undefined, 2));
    return;
  }
  if (command === 'repo') {
    if (commandArguments[0] === 'add' && (commandArguments[1] === '--interactive' || commandArguments.length === 1)) {
      if (commandArguments.length > 2) throw new Error('Use --interactive without other options');
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      const iterator = input[Symbol.asyncIterator]();
      const ask = async (question: string): Promise<string> => { process.stdout.write(question); const answer = await iterator.next(); if (answer.done) throw new Error('Repository setup ended before completion'); return answer.value.trim(); };
      try {
        const args = await interactiveRepositoryArguments(ask);
        manageRepositories(getDaemonConfigurationPath(), args);
      } finally { input.close(); }
      return;
    }
    manageRepositories(getDaemonConfigurationPath(), commandArguments);
    return;
  }
  if (command === 'logs') {
    const configurationArgument = commandArguments[0]?.startsWith('--') === true ? undefined : commandArguments[0];
    const options = commandArguments.slice(configurationArgument === undefined ? 0 : 1);
    let tailCount = 200;
    for (let index = 0; index < options.length; index += 1) {
      if (options[index] === '--tail' && options[index + 1] !== undefined) {
        tailCount = Number(options[index + 1]);
        index += 1;
      } else throw new Error('Usage: orangemesh logs [daemon.json] [--tail N]');
    }
    if (!Number.isInteger(tailCount) || tailCount < 1 || tailCount > 10_000) throw new Error('--tail must be an integer from 1 to 10000');
    printLogs(getDaemonConfigurationPath(configurationArgument), tailCount);
    return;
  }
  if (command === 'blocks') {
    if (commandArguments.length > 1) throw new Error('Usage: orangemesh blocks [daemon.json]');
    listPeerBlocks(getDaemonConfigurationPath(commandArguments[0]));
    return;
  }
  if (command === 'messages') {
    const configurationArgument = commandArguments[0]?.startsWith('--') === true ? undefined : commandArguments[0];
    const options = commandArguments.slice(configurationArgument === undefined ? 0 : 1);
    let limit = 100;
    let includeContent = false;
    for (let index = 0; index < options.length; index += 1) {
      if (options[index] === '--limit' && options[index + 1] !== undefined) {
        limit = Number(options[index + 1]);
        index += 1;
      } else if (options[index] === '--content') includeContent = true;
      else throw new Error('Usage: orangemesh messages [daemon.json] [--limit N] [--content]');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error('--limit must be an integer from 1 to 10000');
    printMessages(getDaemonConfigurationPath(configurationArgument), limit, includeContent);
    return;
  }
  if (command === 'block' || command === 'unblock') {
    if (commandArguments.length < 1 || commandArguments.length > 2) throw new Error(`Usage: orangemesh ${command} [username] [deviceId]`);
    updatePeerBlocks(getDaemonConfigurationPath(), command, commandArguments[0] as string, commandArguments[1]);
    return;
  }
  if (command === 'identity') {
    const [identityCommand, ...identityArguments] = commandArguments;
    if (identityCommand === 'generate') {
      const [usernameArgument, outputArgument, ...extraArguments] = identityArguments;
      if (usernameArgument === undefined || extraArguments.length > 0) throw new Error(usage);
      const outputPath = outputArgument === undefined ? join(homedir(), '.orangemesh', 'identity.json') : resolve(outputArgument);
      const identity = createIdentityForUsername(usernameArgument, outputPath);
      console.log(`Created device identity ${identity.deviceId} at ${outputPath}`);
      return;
    }
    if (identityCommand === 'enroll') {
      const [identityPath, issuerKeyPath, outputArgument, ...extraArguments] = identityArguments;
      if (identityPath === undefined || issuerKeyPath === undefined || extraArguments.length > 0) throw new Error(usage);
      const outputPath = outputArgument === undefined ? `${resolve(identityPath)}.enrollment.json` : resolve(outputArgument);
      const identity = loadDeviceIdentity(resolve(identityPath));
      const enrollment = createEnrollment(identity, readFileSync(resolve(issuerKeyPath), 'utf8'));
      writeFileSync(outputPath, JSON.stringify(enrollment, undefined, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(`Created enrollment for ${identity.deviceId} at ${outputPath}`);
      return;
    }
    if (identityCommand === 'issuer-generate') {
      const [privateKeyArgument, publicKeyArgument, ...extraArguments] = identityArguments;
      if (extraArguments.length > 0) throw new Error(usage);
      const privateKeyPath = resolve(privateKeyArgument ?? 'issuer-key.pem');
      const publicKeyPath = resolve(publicKeyArgument ?? 'issuer-public.pem');
      createIssuerKeyPair(privateKeyPath, publicKeyPath);
      console.log(`Created issuer key pair. Keep private key offline: ${privateKeyPath}`);
      console.log(`Distribute only the public key: ${publicKeyPath}`);
      return;
    }
    throw new Error(usage);
  }
  if (command === 'join') {
    const [joinCommand, ...joinArguments] = commandArguments;
    if (joinCommand === 'request' && joinArguments.length === 0) {
      await runJoinRequestInteractive();
      return;
    }
    if (joinCommand === 'apply' && (joinArguments.length === 1 || joinArguments.length === 2)) {
      applyJoinBundle(joinArguments[0] as string, joinArguments[1] === undefined ? undefined : resolve(joinArguments[1]));
      return;
    }
    throw new Error(usage);
  }
  if (command === 'pair' && commandArguments[0] === 'invite' && commandArguments.length <= 2) {
    createPairInvitationFile(commandArguments[1] === undefined ? undefined : resolve(commandArguments[1]));
    return;
  }
  if (command === 'pair' && commandArguments[0] === 'accept' && (commandArguments.length === 2 || commandArguments.length === 3)) {
    const [, peerInvitation, directoryArgument] = commandArguments;
    await runPairAcceptInteractive(peerInvitation as string, directoryArgument === undefined ? undefined : resolve(directoryArgument));
    return;
  }
  if (command === 'pair' && commandArguments[0] === 'create' && (commandArguments.length === 5 || commandArguments.length === 6)) {
    const [, requestA, requestB, issuerKey, issuerPublic, outputDirectory] = commandArguments;
    createPairBundles(requestA as string, requestB as string, issuerKey as string, issuerPublic as string, resolve(outputDirectory ?? 'orangemesh-bundles'));
    return;
  }
  if (command === 'agent') {
    const [agentCommand, ...agentArguments] = commandArguments;
    const legacyAgentCommands = new Set(['use', 'use-command', 'register', 'register-synthetic', 'disable']);
    const hasLegacyPath = agentArguments.length > 0 && legacyAgentCommands.has(agentCommand ?? '') && agentArguments[0]?.toLowerCase().endsWith('.json') === true;
    const configurationArgument = hasLegacyPath ? agentArguments.shift() : undefined;
    const [nameArgument, executableArgument, verificationArgument, ...extraArguments] = agentArguments;
    const configurationPath = getDaemonConfigurationPath(configurationArgument);
    if (agentCommand === 'providers' && configurationArgument === undefined && nameArgument === undefined && executableArgument === undefined && verificationArgument === undefined && extraArguments.length === 0) {
      listProviders();
      return;
    }
    if (agentCommand === 'use' && nameArgument !== undefined && (executableArgument === undefined || executableArgument.length > 0) && verificationArgument === undefined && extraArguments.length === 0) {
      if (nameArgument !== 'cursor' && nameArgument !== 'codex' && nameArgument !== 'claude' && nameArgument !== 'copilot') throw new Error('Provider must be cursor, codex, claude, or copilot');
      writeAgentConfiguration(configurationPath, providerConfiguration(nameArgument, executableArgument), true);
      return;
    }
    if (agentCommand === 'use-command' && nameArgument !== undefined && executableArgument !== undefined && verificationArgument !== undefined && extraArguments.length >= 1) {
      const [workspaceArgument, outputFormatArgument, verifiedArgument, ...fixedArguments] = [verificationArgument, ...extraArguments];
      if (verifiedArgument !== '--verified' || workspaceArgument === undefined || outputFormatArgument === undefined) throw new Error(usage);
      writeAgentConfiguration(configurationPath, customProviderConfiguration(nameArgument, executableArgument, workspaceArgument, outputFormatArgument, fixedArguments), true);
      return;
    }
    if (agentCommand === 'register' && nameArgument !== undefined && executableArgument !== undefined && verificationArgument === '--verified' && extraArguments.length === 0) {
      writeAgentConfiguration(configurationPath, { messageStoreFile: 'agent-messages.db', connector: { name: nameArgument, type: 'process', capabilities: ['question', 'work-context'], executable: resolve(executableArgument), arguments: [], controlsVerified: true } }, true);
      return;
    }
    if (agentCommand === 'register-synthetic' && nameArgument !== undefined && executableArgument === undefined && verificationArgument === undefined && extraArguments.length === 0) {
      writeAgentConfiguration(configurationPath, { messageStoreFile: 'agent-messages.db', connector: { name: nameArgument, type: 'synthetic', capabilities: ['question', 'work-context'] } }, true);
      return;
    }
    if (agentCommand === 'disable' && nameArgument === undefined && executableArgument === undefined && verificationArgument === undefined && extraArguments.length === 0) {
      writeAgentConfiguration(configurationPath, { messageStoreFile: 'agent-messages.db', connector: { name: 'disabled', type: 'disabled', capabilities: ['question', 'work-context'] } }, true);
      return;
    }
    throw new Error(usage);
  }
  if (command === 'peer' && commandArguments[0] === 'ask' && (commandArguments.length === 3 || commandArguments.length === 4)) {
    const configurationArgument = commandArguments.length === 4 ? commandArguments[1] : undefined;
    const username = commandArguments.length === 4 ? commandArguments[2] : commandArguments[1];
    const prompt = commandArguments.length === 4 ? commandArguments[3] : commandArguments[2];
    const runtime = loadMcpRuntime(getDaemonConfigurationPath(configurationArgument));
    try {
      await runtime.daemon.start();
      const result = await runtime.api.queryPeer({ username: username as string, capability: 'question', prompt: prompt as string, deadlineAt: new Date(Date.now() + 29 * 60 * 1000).toISOString() });
      console.log(JSON.stringify(publicAgentMessage(result), undefined, 2));
    } finally {
      await runtime.daemon.stop();
      runtime.store.close();
      runtime.agentStore.close();
    }
    return;
  }
  if (command === 'daemon' && commandArguments.length <= 1) {
    const runtime = loadMcpRuntime(getDaemonConfigurationPath(commandArguments[0]));
    try {
      await runtime.daemon.start();
      console.log('OrangeMesh daemon started with peer routing and local agent connector');
      await new Promise<void>((resolvePromise) => {
        const onSignal = (): void => { void runtime.daemon.stop().finally(resolvePromise); };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
      });
    } finally {
      runtime.store.close();
      runtime.agentStore.close();
    }
    return;
  }
  if (command === 'mcp' && commandArguments.length <= 1) {
    const runtime = loadMcpRuntime(getDaemonConfigurationPath(commandArguments[0]));
    try {
      await runtime.daemon.start();
      await new McpStdioServer(runtime.api, process.stdin, process.stdout).start();
    } finally {
      await runtime.daemon.stop();
      runtime.store.close();
      runtime.agentStore.close();
    }
    return;
  }
  throw new Error(usage);
}

runOrangeMeshCli(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
