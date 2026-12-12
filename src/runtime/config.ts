import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { loadMeshDaemonRuntime } from '../mesh/config.ts';
import { MeshProtocolError } from '../mesh/protocol.ts';
import { DisabledAdapter, SyntheticReadAdapter } from '../adapters/adapter.ts';
import { LocalProcessAdapter } from '../adapters/process.ts';
import { LocalMcpApi } from './mcp.ts';
import { createTaskRpcHandler, RemoteTaskClient } from './remote.ts';
import { AgentBroker, AgentMessageStore, DisabledAgentConnector, ProcessAgentConnector, ProviderAgentConnector, RemoteAgentClient, SyntheticAgentConnector, type AgentCapability, type AgentConnector, type ProviderOutputFormat } from './agent.ts';
import { RepositoryPolicy, type RepositoryRule } from './repository.ts';
import { TaskService } from './service.ts';
import { RepositoryRoutingConnector } from './routing.ts';
import { tmpdir } from 'node:os';
import { TaskStore } from './tasks.ts';

interface Phase2ConfigFile {
  readonly taskStoreFile?: string;
  readonly adapter?: 'disabled' | 'synthetic' | 'process';
  readonly adapterControlsVerified?: boolean;
  readonly adapterExecutable?: string;
  readonly adapterArguments?: readonly string[];
  readonly adapterEnvironment?: Readonly<Record<string, string>>;
  readonly repositories: readonly RepositoryRule[];
  readonly peerUsername?: string;
  readonly peerDeviceId?: string;
  readonly blockedPeers?: readonly PeerBlock[];
}

interface PeerBlock {
  readonly username: string;
  readonly deviceId?: string;
}

interface AgentConnectorConfig {
  readonly name: string;
  readonly type: 'disabled' | 'synthetic' | 'process' | 'provider';
  readonly capabilities: readonly AgentCapability[];
  readonly provider?: 'cursor' | 'codex' | 'claude' | 'copilot' | 'custom';
  readonly executable?: string;
  readonly arguments?: readonly string[];
  readonly outputFormat?: ProviderOutputFormat;
  readonly workingDirectory?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly inheritEnvironment?: boolean;
  readonly controlsVerified?: boolean;
}

interface AgentConfigFile {
  readonly messageStoreFile?: string;
  readonly connector?: AgentConnectorConfig;
}

export interface McpRuntime {
  readonly api: LocalMcpApi;
  readonly store: TaskStore;
  readonly agentStore: AgentMessageStore;
  readonly daemon: ReturnType<typeof loadMeshDaemonRuntime>['daemon'];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new MeshProtocolError('INVALID_REQUEST', `${name} must be a non-empty string`);
  return value.trim();
}

function parsePeerBlocks(value: unknown): readonly PeerBlock[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new MeshProtocolError('INVALID_REQUEST', 'blockedPeers must be an array');
  return value.map((entry: unknown) => {
    if (!isObject(entry)) throw new MeshProtocolError('INVALID_REQUEST', 'blocked peer must be an object');
    const username = requiredString(entry.username, 'blocked peer username');
    const deviceId = entry.deviceId === undefined ? undefined : requiredString(entry.deviceId, 'blocked peer deviceId');
    return { username, ...(deviceId === undefined ? {} : { deviceId }) };
  });
}

function configuredPath(configurationPath: string, value: string): string {
  return isAbsolute(value) ? value : resolve(dirname(configurationPath), value);
}

function readAgentConfig(configurationPath: string): AgentConfigFile {
  const path = join(dirname(configurationPath), 'agent.json');
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch (error: unknown) { throw new MeshProtocolError('INVALID_REQUEST', `Unable to read agent configuration: ${String(error)}`); }
  if (!isObject(parsed)) throw new MeshProtocolError('INVALID_REQUEST', 'agent configuration must be an object');
  const connectorValue = parsed.connector;
  if (connectorValue === undefined) return { ...(parsed.messageStoreFile === undefined ? {} : { messageStoreFile: requiredString(parsed.messageStoreFile, 'messageStoreFile') }) };
  if (!isObject(connectorValue)) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector configuration is invalid');
  const name = requiredString(connectorValue.name, 'connector name');
  const type = connectorValue.type === undefined ? 'disabled' : connectorValue.type;
  if (type !== 'disabled' && type !== 'synthetic' && type !== 'process' && type !== 'provider') throw new MeshProtocolError('INVALID_REQUEST', 'agent connector type is invalid');
  const rawCapabilities = connectorValue.capabilities === undefined ? ['question', 'work-context'] : connectorValue.capabilities;
  if (!Array.isArray(rawCapabilities) || !rawCapabilities.every((value) => value === 'question' || value === 'work-context')) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector capabilities are invalid');
  const args = connectorValue.arguments === undefined ? [] : connectorValue.arguments;
  if (!Array.isArray(args) || !args.every((value) => typeof value === 'string' && value.length <= 4096)) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector arguments are invalid');
  let environment: Readonly<Record<string, string>> | undefined;
  if (connectorValue.environment !== undefined) {
    if (!isObject(connectorValue.environment)) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector environment is invalid');
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(connectorValue.environment)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 4096) throw new MeshProtocolError('INVALID_REQUEST', 'agent connector environment is invalid');
      values[key] = value;
    }
    environment = values;
  }
  const provider = connectorValue.provider === undefined ? undefined : connectorValue.provider;
  if (provider !== undefined && provider !== 'cursor' && provider !== 'codex' && provider !== 'claude' && provider !== 'copilot' && provider !== 'custom') throw new MeshProtocolError('INVALID_REQUEST', 'agent provider is invalid');
  const outputFormat = connectorValue.outputFormat === undefined ? undefined : connectorValue.outputFormat;
  if (outputFormat !== undefined && outputFormat !== 'text' && outputFormat !== 'json' && outputFormat !== 'codex-jsonl') throw new MeshProtocolError('INVALID_REQUEST', 'agent provider output format is invalid');
  const workingDirectory = connectorValue.workingDirectory === undefined ? undefined : requiredString(connectorValue.workingDirectory, 'agent provider working directory');
  if (connectorValue.inheritEnvironment !== undefined && typeof connectorValue.inheritEnvironment !== 'boolean') throw new MeshProtocolError('INVALID_REQUEST', 'agent provider environment inheritance is invalid');
  if (type === 'provider') {
    if (provider === undefined || provider === 'custom' && outputFormat === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'agent provider profile is incomplete');
    if (workingDirectory === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'agent provider working directory is required');
  }
  return {
    ...(parsed.messageStoreFile === undefined ? {} : { messageStoreFile: requiredString(parsed.messageStoreFile, 'messageStoreFile') }),
    connector: {
      name,
      type,
      capabilities: rawCapabilities as AgentCapability[],
      ...(provider === undefined ? {} : { provider }),
      ...(connectorValue.executable === undefined ? {} : { executable: requiredString(connectorValue.executable, 'connector executable') }),
      arguments: args,
      ...(outputFormat === undefined ? {} : { outputFormat }),
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
      ...(environment === undefined ? {} : { environment }),
      ...(connectorValue.inheritEnvironment === true ? { inheritEnvironment: true } : {}),
      ...(connectorValue.controlsVerified === true ? { controlsVerified: true } : {}),
    },
  };
}

function readPhase2Config(configurationPath: string): Phase2ConfigFile {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(configurationPath, 'utf8')); } catch (error: unknown) {
    throw new MeshProtocolError('INVALID_REQUEST', `Unable to read MCP configuration: ${String(error)}`);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.repositories)) throw new MeshProtocolError('INVALID_REQUEST', 'repositories must be an array');
  const repositories: RepositoryRule[] = [];
  for (const entry of parsed.repositories) {
    if (!isObject(entry) || !Array.isArray(entry.allowedUsernames)) throw new MeshProtocolError('INVALID_REQUEST', 'repository rule is invalid');
    repositories.push({
      alias: requiredString(entry.alias, 'repository alias'),
      ...(entry.root === undefined ? {} : { root: configuredPath(configurationPath, requiredString(entry.root, 'repository root')) }),
      ...(entry.paths === undefined ? {} : { paths: (() => {
        if (!Array.isArray(entry.paths)) throw new MeshProtocolError('INVALID_REQUEST', 'repository paths must be an array');
        return entry.paths.map((item: unknown) => {
          if (!isObject(item)) throw new MeshProtocolError('INVALID_REQUEST', 'repository path is invalid');
          return { name: requiredString(item.name, 'path name'), path: configuredPath(configurationPath, requiredString(item.path, 'repository path')), ...(item.description === undefined ? {} : { description: requiredString(item.description, 'path description') }) };
        });
      })() }),
      ...(entry.displayName === undefined ? {} : { displayName: requiredString(entry.displayName, 'display name') }),
      ...(entry.access === undefined ? {} : { access: (() => { if (entry.access !== 'read-only') throw new MeshProtocolError('REPOSITORY_DENIED', 'repository access must be read-only'); return 'read-only' as const; })() }),
      allowedUsernames: entry.allowedUsernames.map((username: unknown) => requiredString(username, 'allowed username')),
      ...(entry.description === undefined ? {} : { description: requiredString(entry.description, 'repository description') }),
    });
  }
  const adapter = parsed.adapter === undefined ? 'disabled' : parsed.adapter;
  if (adapter !== 'disabled' && adapter !== 'synthetic' && adapter !== 'process') throw new MeshProtocolError('ADAPTER_DISABLED', 'unknown adapter type');
  const adapterArguments = parsed.adapterArguments === undefined ? [] : parsed.adapterArguments;
  if (!Array.isArray(adapterArguments) || !adapterArguments.every((argument) => typeof argument === 'string' && argument.length <= 4096)) throw new MeshProtocolError('INVALID_REQUEST', 'adapterArguments is invalid');
  let adapterEnvironment: Readonly<Record<string, string>> | undefined;
  if (parsed.adapterEnvironment !== undefined) {
    if (!isObject(parsed.adapterEnvironment)) throw new MeshProtocolError('INVALID_REQUEST', 'adapterEnvironment is invalid');
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.adapterEnvironment)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 4096) throw new MeshProtocolError('INVALID_REQUEST', 'adapterEnvironment is invalid');
      values[key] = value;
    }
    adapterEnvironment = values;
  }
  const blockedPeers = parsePeerBlocks(parsed.blockedPeers);
  return {
    repositories,
    adapter,
    taskStoreFile: parsed.taskStoreFile === undefined ? join(homedir(), '.orangemesh', 'tasks.db') : configuredPath(configurationPath, requiredString(parsed.taskStoreFile, 'taskStoreFile')),
    ...(parsed.peerUsername === undefined ? {} : { peerUsername: requiredString(parsed.peerUsername, 'peerUsername') }),
    ...(parsed.peerDeviceId === undefined ? {} : { peerDeviceId: requiredString(parsed.peerDeviceId, 'peerDeviceId') }),
    ...(blockedPeers === undefined ? {} : { blockedPeers }),
    ...(adapter === 'process' && parsed.adapterControlsVerified === true ? { adapterControlsVerified: true } : {}),
    ...(parsed.adapterExecutable === undefined ? {} : { adapterExecutable: requiredString(parsed.adapterExecutable, 'adapterExecutable') }),
    adapterArguments,
    ...(adapterEnvironment === undefined ? {} : { adapterEnvironment }),
  };
}

export function loadMcpRuntime(configurationPath: string): McpRuntime {
  const daemonRuntime = loadMeshDaemonRuntime(configurationPath);
  const config = readPhase2Config(configurationPath);
  const agentConfig = readAgentConfig(configurationPath);
  const store = new TaskStore(config.taskStoreFile ?? join(homedir(), '.orangemesh', 'tasks.db'));
  const policy = new RepositoryPolicy(config.repositories);
  let adapter;
  if (config.adapter === 'synthetic') adapter = new SyntheticReadAdapter();
  else if (config.adapter === 'disabled') adapter = new DisabledAdapter();
  else {
    if (config.adapterControlsVerified !== true) throw new MeshProtocolError('ADAPTER_DISABLED', 'process adapter controls have not been verified');
    if (config.adapterExecutable === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'adapterExecutable is required for the process adapter');
    adapter = new LocalProcessAdapter({ controlsVerified: true, executable: configuredPath(configurationPath, config.adapterExecutable), fixedArguments: config.adapterArguments ?? [], ...(config.adapterEnvironment === undefined ? {} : { environment: config.adapterEnvironment }) });
  }
  const tasks = new TaskService(store, policy, adapter);
  const hasPeerUsername = config.peerUsername !== undefined;
  const hasPeerDeviceId = config.peerDeviceId !== undefined;
  if (hasPeerUsername !== hasPeerDeviceId) throw new MeshProtocolError('INVALID_REQUEST', 'peerUsername and peerDeviceId must be configured together');
  const peerBlocked = hasPeerUsername && hasPeerDeviceId && (config.blockedPeers ?? []).some((entry) => entry.username === config.peerUsername && (entry.deviceId === undefined || entry.deviceId === config.peerDeviceId));
  const remote = hasPeerUsername && hasPeerDeviceId
    && !peerBlocked
    ? new RemoteTaskClient(daemonRuntime.daemon, { username: config.peerUsername as string, deviceId: config.peerDeviceId as string })
    : undefined;
  const connectorConfig = agentConfig.connector;
  let connector: AgentConnector;
  if (connectorConfig === undefined || connectorConfig.type === 'disabled') connector = new DisabledAgentConnector();
  else if (connectorConfig.type === 'synthetic') connector = new SyntheticAgentConnector();
  else if (connectorConfig.type === 'process') {
    if (connectorConfig.controlsVerified !== true) throw new MeshProtocolError('ADAPTER_DISABLED', 'agent connector controls have not been verified');
    if (connectorConfig.executable === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'connector executable is required for a process connector');
    connector = new ProcessAgentConnector({ controlsVerified: true, executable: configuredPath(configurationPath, connectorConfig.executable), fixedArguments: connectorConfig.arguments ?? [], ...(connectorConfig.environment === undefined ? {} : { environment: connectorConfig.environment }) });
  } else {
    if (connectorConfig.controlsVerified !== true) throw new MeshProtocolError('ADAPTER_DISABLED', 'agent provider controls have not been verified');
    if (connectorConfig.executable === undefined || connectorConfig.workingDirectory === undefined || connectorConfig.outputFormat === undefined) throw new MeshProtocolError('INVALID_REQUEST', 'agent provider configuration is incomplete');
    const providerOptions = { controlsVerified: true, executable: configuredPath(configurationPath, connectorConfig.executable), fixedArguments: connectorConfig.arguments ?? [], outputFormat: connectorConfig.outputFormat, ...(connectorConfig.environment === undefined ? {} : { environment: connectorConfig.environment }), ...(connectorConfig.inheritEnvironment === true ? { inheritEnvironment: true } : {}) };
    connector = new RepositoryRoutingConnector(policy, new ProviderAgentConnector({ ...providerOptions, workingDirectory: tmpdir() }), (root) => new ProviderAgentConnector({ ...providerOptions, workingDirectory: root }));
  }
  const agentStore = new AgentMessageStore(agentConfig.messageStoreFile === undefined ? join(homedir(), '.orangemesh', 'agent-messages.db') : configuredPath(configurationPath, agentConfig.messageStoreFile));
  const agentBroker = new AgentBroker(agentStore, connector, connectorConfig?.capabilities ?? ['question', 'work-context']);
  const remoteAgent = hasPeerUsername && hasPeerDeviceId
    && !peerBlocked
    ? new RemoteAgentClient(daemonRuntime.daemon, { username: config.peerUsername as string, deviceId: config.peerDeviceId as string }, daemonRuntime.identity, agentStore)
    : undefined;
  const taskHandler = remote === undefined ? undefined : createTaskRpcHandler(tasks, remote.targetActor, daemonRuntime.transport.peerFingerprint);
  const agentHandler = remoteAgent === undefined ? undefined : agentBroker.handler(remoteAgent.targetActor, daemonRuntime.transport.peerFingerprint);
  daemonRuntime.daemon.setAdditionalHandler(async (request, peerFingerprint) => {
    if (request.type.startsWith('task.')) {
      if (taskHandler === undefined) throw new MeshProtocolError('FORBIDDEN', 'repository task routing is not configured');
      return taskHandler(request, peerFingerprint);
    }
    if (agentHandler === undefined) throw new MeshProtocolError('FORBIDDEN', 'agent peer routing is not configured');
    return agentHandler(request, peerFingerprint);
  });
  return { api: new LocalMcpApi(daemonRuntime.identity, daemonRuntime.directory, tasks, remote, remoteAgent), store, agentStore, daemon: daemonRuntime.daemon };
}
