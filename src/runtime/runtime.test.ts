import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { DirectoryStore } from '../mesh/directory.ts';
import { MeshProtocolError } from '../mesh/protocol.ts';
import { McpStdioServer, LocalMcpApi } from './mcp.ts';
import { RepositoryPolicy } from './repository.ts';
import { TaskService } from './service.ts';
import { RepositoryRoutingConnector } from './routing.ts';
import { manageRepositories } from '../repositories.ts';
import { TaskStore, type TaskActor } from './tasks.ts';
import { DisabledAdapter, SyntheticReadAdapter, validateAdapterResult } from '../adapters/adapter.ts';
import { createTaskRpcHandler } from './remote.ts';
import { LocalProcessAdapter } from '../adapters/process.ts';
import { createMeshRpcServer, requestMeshRpc } from '../mesh/rpc.ts';
import type { ProbeConfiguration } from '../network/network.ts';
import { AgentBroker, AgentMessageStore, ProcessAgentConnector, ProviderAgentConnector, SyntheticAgentConnector } from './agent.ts';

const actor: TaskActor = { username: 'alice', deviceId: 'device-alice' };
const loopback = '127.0.0.1';

function repository(): { path: string; policy: RepositoryPolicy } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'orangemesh-repository-')));
  mkdirSync(join(path, 'src'));
  return { path, policy: new RepositoryPolicy([{ alias: 'demo', root: path, allowedUsernames: ['alice', 'bob'] }]) };
}

function request() {
  return { kind: 'question' as const, repoAlias: 'demo', prompt: 'What files are in src?', deadlineAt: new Date(Date.now() + 20_000).toISOString(), idempotencyKey: 'request-1' };
}

function certificate(directory: string, name: string): { certificate: Buffer; privateKey: Buffer; fingerprint: string } {
  const keyFile = join(directory, `${name}.key`);
  const certFile = join(directory, `${name}.pem`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '1', '-subj', `/CN=${name}`, '-addext', `subjectAltName=IP:${loopback}`, '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth,clientAuth', '-keyout', keyFile, '-out', certFile]);
  const cert = readFileSync(certFile);
  return { certificate: cert, privateKey: readFileSync(keyFile), fingerprint: new X509Certificate(cert).fingerprint256 };
}

test('repository policy is explicit, read-only, and root confined', () => {
  const setup = repository();
  assert.equal(setup.policy.authorize(actor, 'demo', 'read').root, setup.path);
  assert.throws(() => setup.policy.authorize({ ...actor, username: 'mallory' }, 'demo', 'read'), (error: unknown) => error instanceof MeshProtocolError && error.code === 'REPOSITORY_DENIED');
  assert.throws(() => setup.policy.resolveReadPath(setup.policy.authorize(actor, 'demo', 'read'), '../outside'), (error: unknown) => error instanceof MeshProtocolError && error.code === 'REPOSITORY_DENIED');
  assert.equal(setup.policy.resolveReadPath(setup.policy.authorize(actor, 'demo', 'read'), 'src'), join(setup.path, 'src'));
});

test('task service admits idempotent read-only work and completes it', async () => {
  const setup = repository();
  const store = new TaskStore(':memory:');
  const service = new TaskService(store, setup.policy, new SyntheticReadAdapter());
  const input = request();
  const first = service.submit(actor, input);
  const duplicate = service.submit(actor, input);
  assert.equal(duplicate.taskId, first.taskId);
  await service.waitForIdle();
  const completed = service.status(actor, first.taskId);
  assert.equal(completed.state, 'succeeded');
  assert.match(completed.result?.answer ?? '', /Synthetic read-only adapter/);
  store.close();
});

test('running work is cancelled and interrupted work is recovered', async () => {
  const setup = repository();
  const store = new TaskStore(':memory:');
  const service = new TaskService(store, setup.policy, {
    async execute(_context, signal) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new MeshProtocolError('TASK_STATE', 'cancelled');
    },
  });
  const task = service.submit(actor, { ...request(), idempotencyKey: 'request-2' });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const cancelled = service.cancel(actor, task.taskId);
  await service.waitForIdle();
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(service.status(actor, task.taskId).state, 'cancelled');

  const interrupted = store.admit(actor, { ...request(), idempotencyKey: 'request-3' });
  store.start(interrupted.taskId);
  const recovered = new TaskService(store, setup.policy, new SyntheticReadAdapter());
  assert.equal(recovered.status(actor, interrupted.taskId).state, 'failed');
  assert.equal(recovered.status(actor, interrupted.taskId).errorCode, 'DAEMON_RESTARTED');
  store.close();
});

test('MCP stdio keeps stdout as JSON-RPC and exposes bounded tools', async () => {
  const setup = repository();
  const store = new TaskStore(':memory:');
  const service = new TaskService(store, setup.policy, new SyntheticReadAdapter());
  const api = new LocalMcpApi(actor, new DirectoryStore(new Map()), service);
  const input = Readable.from([
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
    `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask_agent', arguments: { username: 'alice', repoAlias: 'demo', prompt: 'Read only', idempotencyKey: 'mcp-1' } } })}\n`,
  ]);
  const outputLines: string[] = [];
  const output = new Writable({ write(chunk, _encoding, callback) { outputLines.push(String(chunk)); callback(); } });
  await new McpStdioServer(api, input, output).start();
  const responses = outputLines.join('').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(responses.length, 3);
  assert.equal(responses[0]?.id, 1);
  const tools = responses[1]?.result as { tools: readonly { name: string }[] };
  assert.ok(tools.tools.some((tool) => tool.name === 'cancel_task'));
  const call = responses[2]?.result as { structuredContent: { taskId: string; state: string } };
  assert.equal(call.structuredContent.state, 'queued');
  store.close();
});

test('adapter boundary rejects escaping references, redacts sensitive output, and disables production execution', async () => {
  assert.throws(() => validateAdapterResult({ answer: 'ok', references: [{ path: '../secret.txt' }] }), (error: unknown) => error instanceof MeshProtocolError && error.code === 'INVALID_REQUEST');
  const safe = validateAdapterResult({ answer: 'token=abc123 at C:\\private\\file.txt', references: [] });
  assert.match(safe.answer, /\[redacted\]/);
  assert.doesNotMatch(safe.answer, /C:\\private/);
  await assert.rejects(() => new DisabledAdapter().execute({ actor, repository: { alias: 'demo', root: 'C:\\private' }, prompt: 'read' }, new AbortController().signal), (error: unknown) => error instanceof MeshProtocolError && error.code === 'ADAPTER_DISABLED');
});

test('remote task RPC binds the peer certificate to the configured principal', async () => {
  const setup = repository();
  const store = new TaskStore(':memory:');
  const service = new TaskService(store, setup.policy, new SyntheticReadAdapter());
  const peer = { username: 'bob', deviceId: 'device-bob' };
  const handler = createTaskRpcHandler(service, peer, 'peer-fingerprint');
  const request = { v: 1 as const, requestId: '00000000-0000-4000-8000-000000000001', type: 'task.submit', payload: { kind: 'question' as const, repoAlias: 'demo', prompt: 'remote read', deadlineAt: new Date(Date.now() + 20_000).toISOString(), idempotencyKey: 'remote-1' } };
  const submitted = await handler(request, 'peer-fingerprint') as { taskId: string; state: string };
  assert.equal(submitted.state, 'queued');
  await service.waitForIdle();
  const status = await handler({ ...request, type: 'task.status', payload: { taskId: submitted.taskId } }, 'peer-fingerprint') as { state: string };
  assert.equal(status.state, 'succeeded');
  assert.throws(() => handler(request, 'wrong-fingerprint'), (error: unknown) => error instanceof MeshProtocolError && error.code === 'UNAUTHORIZED');
  store.close();
});

test('agent broker routes a peer query through the local connector and persists the exchange', async () => {
  const store = new AgentMessageStore(':memory:');
  const broker = new AgentBroker(store, new SyntheticAgentConnector(), ['question', 'work-context']);
  const requestId = '00000000-0000-4000-8000-000000000002';
  const result = await broker.query(actor, { requestId, capability: 'work-context', prompt: 'What project is active?', deadlineAt: new Date(Date.now() + 20_000).toISOString(), idempotencyKey: 'context-1' });
  assert.equal(result.state, 'succeeded');
  assert.equal(result.result?.context?.project, 'synthetic-project');
  assert.equal(store.get(requestId).result?.context?.status, 'available');
  const duplicate = await broker.query(actor, { requestId, capability: 'work-context', prompt: 'What project is active?', deadlineAt: new Date(Date.now() + 20_000).toISOString(), idempotencyKey: 'context-1' });
  assert.equal(duplicate.requestId, requestId);
  store.close();
});

test('process agent connector uses the bounded stdio protocol', async () => {
  const script = "process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({answer:'connector response',context:{project:'demo',status:'available'}})))";
  const connector = new ProcessAgentConnector({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script], environment: {}, timeoutMs: 10_000 });
  const result = await connector.query({ requestId: '00000000-0000-4000-8000-000000000003', requester: actor, capability: 'question', prompt: 'hello', deadlineAt: new Date(Date.now() + 20_000).toISOString() }, new AbortController().signal);
  assert.equal(result.answer, 'connector response');
  assert.equal(result.context?.project, 'demo');
});

test('provider connector runs a fixed local CLI and parses bounded output', async () => {
  const script = "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'provider response'}}))";
  const connector = new ProviderAgentConnector({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script, '{prompt}'], outputFormat: 'codex-jsonl', workingDirectory: process.cwd(), environment: {} });
  const result = await connector.query({ requestId: '00000000-0000-4000-8000-000000000004', requester: actor, capability: 'question', prompt: 'hello', deadlineAt: new Date(Date.now() + 20_000).toISOString() }, new AbortController().signal);
  assert.equal(result.answer, 'provider response');
});

test('provider connector parses single-object JSON output', async () => {
  const script = "console.log(JSON.stringify({result:'json provider response'}))";
  const connector = new ProviderAgentConnector({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script, '{prompt}'], outputFormat: 'json', workingDirectory: process.cwd(), environment: {} });
  const result = await connector.query({ requestId: '00000000-0000-4000-8000-000000000005', requester: actor, capability: 'question', prompt: 'hello', deadlineAt: new Date(Date.now() + 20_000).toISOString() }, new AbortController().signal);
  assert.equal(result.answer, 'json provider response');
});

test('provider connector streams text before the process exits', async () => {
  const script = "process.stdout.write('first'); setTimeout(()=>process.stdout.write(' second'),150); setTimeout(()=>process.stdout.end(),300)";
  const connector = new ProviderAgentConnector({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script, '{prompt}'], outputFormat: 'text', workingDirectory: process.cwd(), environment: {}, timeoutMs: 2_000 });
  const chunks: string[] = [];
  const result = await connector.queryStream({ requestId: '00000000-0000-4000-8000-000000000006', requester: actor, capability: 'question', prompt: 'hello', deadlineAt: new Date(Date.now() + 20_000).toISOString() }, new AbortController().signal, (chunk) => chunks.push(chunk));
  assert.deepEqual(chunks, ['first', ' second']);
  assert.equal(result.answer, 'first second');
});

test('agent query traverses the pinned peer RPC session', async (testContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-agent-rpc-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const clientCertificate = certificate(directory, 'agent-client');
  const serverCertificate = certificate(directory, 'agent-server');
  const approvedAddresses = new BlockList();
  approvedAddresses.addAddress(loopback);
  const common = { localAddress: loopback, peerAddress: loopback, port: 0, allowedPeerAddresses: [loopback], approvedAddresses };
  const serverConfiguration: ProbeConfiguration = { ...common, localCertificate: serverCertificate.certificate, localPrivateKey: serverCertificate.privateKey, peerCertificate: clientCertificate.certificate, peerFingerprint: clientCertificate.fingerprint };
  const clientConfiguration: ProbeConfiguration = { ...common, localCertificate: clientCertificate.certificate, localPrivateKey: clientCertificate.privateKey, peerCertificate: serverCertificate.certificate, peerFingerprint: serverCertificate.fingerprint };
  const store = new AgentMessageStore(':memory:');
  const broker = new AgentBroker(store, new SyntheticAgentConnector(), ['question', 'work-context']);
  const server = createMeshRpcServer(serverConfiguration, broker.handler({ username: 'bob', deviceId: 'device-bob' }, clientCertificate.fingerprint));
  testContext.after(() => server.listening ? new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) : Promise.resolve());
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await requestMeshRpc({ ...clientConfiguration, port: address.port }, 'agent.query', { capability: 'work-context', prompt: 'What project is active?', deadlineAt: new Date(Date.now() + 20_000).toISOString() }) as { state: string; result?: { context?: { project?: string } } };
  assert.equal(response.state, 'succeeded');
  assert.equal(response.result?.context?.project, 'synthetic-project');
  store.close();
});

test('remote task RPC travels through pinned loopback mTLS', async (testContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-task-rpc-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const clientCertificate = certificate(directory, 'task-client');
  const serverCertificate = certificate(directory, 'task-server');
  const approvedAddresses = new BlockList();
  approvedAddresses.addAddress(loopback);
  const common = { localAddress: loopback, peerAddress: loopback, port: 0, allowedPeerAddresses: [loopback], approvedAddresses };
  const serverConfiguration: ProbeConfiguration = { ...common, localCertificate: serverCertificate.certificate, localPrivateKey: serverCertificate.privateKey, peerCertificate: clientCertificate.certificate, peerFingerprint: clientCertificate.fingerprint };
  const clientConfiguration: ProbeConfiguration = { ...common, localCertificate: clientCertificate.certificate, localPrivateKey: clientCertificate.privateKey, peerCertificate: serverCertificate.certificate, peerFingerprint: serverCertificate.fingerprint };
  const setup = repository();
  const store = new TaskStore(':memory:');
  const service = new TaskService(store, setup.policy, new SyntheticReadAdapter());
  const server = createMeshRpcServer(serverConfiguration, createTaskRpcHandler(service, { username: 'bob', deviceId: 'device-bob' }, clientCertificate.fingerprint));
  testContext.after(() => server.listening ? new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) : Promise.resolve());
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const payload = { kind: 'question' as const, repoAlias: 'demo', prompt: 'mTLS task', deadlineAt: new Date(Date.now() + 20_000).toISOString(), idempotencyKey: 'tls-task-1' };
  const submitted = await requestMeshRpc({ ...clientConfiguration, port: address.port }, 'task.submit', payload) as { taskId: string; state: string };
  assert.equal(submitted.state, 'queued');
  await service.waitForIdle();
  const status = await requestMeshRpc({ ...clientConfiguration, port: address.port }, 'task.status', { taskId: submitted.taskId }) as { state: string };
  assert.equal(status.state, 'succeeded');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  store.close();
});

test('local process adapter runs only fixed local controls and returns structured output', async () => {
  const setup = repository();
  const script = "process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({answer:'fixed adapter',references:[]})))";
  const adapter = new LocalProcessAdapter({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script], environment: {}, timeoutMs: 10_000 });
  const result = await adapter.execute({ actor, repository: { alias: 'demo', root: setup.path }, prompt: 'safe prompt' }, new AbortController().signal);
  assert.equal(result.answer, 'fixed adapter');
});


test('repository routing restricts choices and rejects invalid or unauthorized model selections', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orangemesh-routing-')));
  const afs = join(base, 'afs'); const tpm = join(base, 'tpm'); mkdirSync(afs); mkdirSync(tpm);
  const policy = new RepositoryPolicy([
    { alias: 'afs', root: afs, description: 'Finance approvals', allowedUsernames: ['alice'] },
    { alias: 'tpm', root: tpm, description: 'Talent management', allowedUsernames: ['bob'] },
  ]);
  let route = '{"repository":"afs"}'; let seen = ''; let chosen = ''; let calls = 0;
  const router = { async query(input: { prompt: string }) { seen = input.prompt; return { answer: route }; } };
  const connector = new RepositoryRoutingConnector(policy, router, (root) => {
    chosen = root; calls += 1;
    return { async query(input) { assert.match(input.prompt, /source of truth/); return { answer: 'Found the finance decision.' }; } };
  });
  const input = { requestId: 'request', requester: actor, capability: 'question' as const, prompt: 'How do finance approvals work?', deadlineAt: new Date(Date.now() + 10_000).toISOString() };
  const answer = await connector.query(input, new AbortController().signal);
  assert.equal(answer.context?.repository, 'afs'); assert.equal(chosen, afs); assert.equal(calls, 1);
  assert.match(seen, /Finance approvals/); assert.doesNotMatch(seen, /Talent management/); assert.equal(seen.includes(afs), false);
  for (const invalid of ['{"repository":"tpm"}', '{"repository":"/tmp/elsewhere"}', '{"repository":null}', 'not JSON']) {
    route = invalid;
    assert.match((await connector.query(input, new AbortController().signal)).answer, /could not identify/);
  }
  assert.equal(calls, 1);
  const denied = await connector.query({ ...input, requester: { username: 'mallory', deviceId: 'x' } }, new AbortController().signal);
  assert.match(denied.answer, /could not identify/); assert.equal(calls, 1);
  rmSync(base, { recursive: true, force: true });
});

test('repository registration adds a local directory for the paired peer and removes it by alias', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orangemesh-registry-'));
  const repo = join(directory, 'AFS'); mkdirSync(repo);
  const config = join(directory, 'daemon.json');
  writeFileSync(config, JSON.stringify({ peerUsername: 'alice', repositories: [] }));
  manageRepositories(config, ['add', repo, '--description', 'Finance approvals']);
  const added = JSON.parse(readFileSync(config, 'utf8')) as { repositories: Array<{ alias: string; root: string; allowedUsernames: string[]; description: string }> };
  assert.equal(added.repositories[0]?.alias, 'afs'); assert.equal(added.repositories[0]?.root, realpathSync(repo));
  assert.deepEqual(added.repositories[0]?.allowedUsernames, ['alice']); assert.equal(added.repositories[0]?.description, 'Finance approvals');
  assert.throws(() => manageRepositories(config, ['add', repo]), /already registered/);
  manageRepositories(config, ['remove', 'afs']);
  assert.deepEqual((JSON.parse(readFileSync(config, 'utf8')) as { repositories: unknown[] }).repositories, []);
  rmSync(directory, { recursive: true, force: true });
});

test('two provider processes route a peer question into the registered repository', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'orangemesh-provider-routing-')));
  const repo = join(directory, 'afs'); mkdirSync(repo);
  const policy = new RepositoryPolicy([{ alias: 'afs', root: repo, description: 'Finance approvals', allowedUsernames: ['alice'] }]);
  const script = `const prompt = process.argv[1]; if (prompt.startsWith('Select the one repository')) console.log(JSON.stringify({repository:'afs'})); else console.log(process.cwd().endsWith('/afs') || process.cwd().endsWith('\\\\afs') ? 'Answered from AFS' : 'Wrong workspace');`;
  const provider = (workingDirectory: string): ProviderAgentConnector => new ProviderAgentConnector({ controlsVerified: true, executable: process.execPath, fixedArguments: ['-e', script, '{prompt}'], outputFormat: 'text', workingDirectory });
  const routing = new RepositoryRoutingConnector(policy, provider(directory), provider);
  const result = await routing.query({ requestId: 'request', requester: actor, capability: 'question', prompt: 'What is the finance approval flow?', deadlineAt: new Date(Date.now() + 10_000).toISOString() }, new AbortController().signal);
  assert.equal(result.answer, 'Answered from AFS'); assert.equal(result.context?.repository, 'afs');
  rmSync(directory, { recursive: true, force: true });
});

test('project routing reports the selected current branch and changed worktree', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orangemesh-branch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'feat/policy-manager-v2', root], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' });
  writeFileSync(join(root, 'new-file.txt'), 'fixture');
  const policy = new RepositoryPolicy([{ alias: 'tpm', root, description: 'Tenant Policy Manager; includes Policy Registry', allowedUsernames: ['alice'] }]);
  const router = { async query() { return { answer: '{"repository":"tpm"}' }; } };
  const connector = new RepositoryRoutingConnector(policy, router, () => ({ async query() { return { answer: 'Found policy context.' }; } }));
  const result = await connector.query({ requestId: 'request', requester: actor, capability: 'question', prompt: 'How does Policy Registry work?', deadlineAt: new Date(Date.now() + 10000).toISOString() }, new AbortController().signal);
  assert.deepEqual(result.context, { repository: 'tpm', branch: 'feat/policy-manager-v2', status: 'working tree has changes' });
});
