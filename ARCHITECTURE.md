# OrangeMesh architecture

## Topology and trust boundaries

```mermaid
flowchart LR
  Client["Coding client"] -->|MCP stdio| MCP["OrangeMesh MCP"]
  MCP -->|per-user IPC| A["Local daemon"]
  A <-->|mTLS over approved private/local IP| B["Peer daemon"]
  B --> DB["Local SQLite"]
  B --> Connector["Local agent connector"]
  B --> Policy["Local repo and egress policy"]
  Policy --> Runner["Isolated CLI runner"]
  Runner --> Repo["Permitted repository snapshot"]
```

Each laptop is an independent node. The configured network must permit direct laptop-to-laptop connections. Configure multiple initial peers to reduce reliance on any one laptop. An offline destination is unavailable until it comes back online. A peer that cannot receive inbound firewall rules may use an outbound session to a peer that can accept the connection; the session remains direct and full-duplex. The requester may retain a bounded local outbox. Gossip carries directory records only. Tasks and repository results travel directly between their authenticated endpoints.

## Module boundaries

| Module | Interface and ownership |
| --- | --- |
| CLI and daemon | `orangemesh daemon`, `orangemesh mcp` and diagnostics in one package. Owns startup ordering, config validation, shutdown and service integration. MCP and CLI use a user-restricted Unix socket or Windows named pipe with an explicit same-user ACL. |
| Endpoint policy | `checkEndpoint(endpoint)`, `watchState()`. Owns exact local address binding, private/local address validation, exact peer-IP allowlists and address-presence checks. Policy loss closes listeners and sockets, fences task admissions/results and cancels active remote work. |
| Identity | `verifyPeer(certificate)`, `verifyRecordSignature(record)`. Owns trust roots, verified usernames and device IDs, validity, renewal and revocation. |
| Transport | `send(endpoint, peerIdentity, message, deadline)`. Bounded, versioned HTTPS or a persistent pinned TLS session with mTLS. Validate the route before connecting and verify that the server certificate matches the intended device identity. A session-listener verifies the address and client identity before dispatch; an outbound peer can still receive requests over the established full-duplex session. Disallow redirects, proxies, relays and public endpoints. |
| Directory | `lookup(username)`, `list(cursor, limit)`, `merge(records)`. Owns seed bootstrap, signed record validation, expiration and periodic gossip. Endpoint addresses are untrusted routing hints until transport checks succeed. |
| Task service | `submit(actor, input)`, `status(actor, taskId)`, `result(actor, taskId)`, `cancel(actor, taskId)`. Owns authorization, state transitions, deadlines, limits, idempotency and recovery. The peer RPC derives `actor` from the pinned peer certificate plus the configured username/device binding; it never trusts an actor supplied in task payloads. |
| Repository policy | `authorize(actor, repoAlias, operation)`. Resolves opaque local aliases to configured, canonical repository snapshots and supplies read and output policy. Verify access again before execution and result release. |
| Runner | `execute(approvedTask, signal)` returns structured output. The fixed-process adapter starts only a locally configured absolute binary with fixed arguments, no shell, a clean explicit environment, bounded output and cancellation. It requires independently verified OS controls before enablement. |
| Storage and audit | Local SQLite with versioned migrations and transactional state changes. Store task state and short-lived result data with restricted OS permissions. Audit metadata includes time, request ID, peer, alias and policy outcome. Exclude prompt and repository content from default audit logs. |
| Agent broker | Routes bounded `agent.query` messages to a locally registered stdio connector. Persists incoming and outgoing message state in a per-device SQLite store, enforces capability and deadline policy, and never resolves a remote repository path. |
| Local connector | A locally selected provider process runs with fixed no-shell arguments in an approved workspace, or a bridge process receives one JSON request on stdin and returns one bounded JSON response on stdout. It is the only component allowed to translate a peer query into a Codex/cloud/other local-agent operation. |
| MCP | Stdio adapter for each supported host. Validates tool input and forwards to the local daemon over IPC. All peer networking and policy decisions belong to the daemon. |

Node supports HTTPS and mutual certificate authentication. Binding a source or listener IP plus checking that the exact address is present establishes an application check. The network policy accepts only private, shared, link-local or loopback IPv4 addresses and rejects wildcard/public endpoints. A host firewall remains useful because application checks cannot enforce every operating-system routing decision. The production daemon must close active connections if the configured local address disappears. [Node HTTPS](https://nodejs.org/api/https.html) · [Node TLS](https://nodejs.org/api/tls.html) · [Node interface enumeration](https://nodejs.org/api/os.html#osnetworkinterfaces)

## Identity and directory

The endpoint policy is only a reachability filter. It does not identify a user or device, and an IP address never grants repository access. Discovery is opt-in: a node advertises only explicitly configured private/local endpoints to authenticated seeds or enrolled peers. There is no public registry, wildcard endpoint, or anonymous discovery path.

Provision a per-device key and a verified corporate username-to-device binding using corporate PKI if it supports the required identity claims. A locally imported, signed enrollment bundle is the fallback design to evaluate. Existing corporate or offline enrollment infrastructure establishes identity outside the mesh. It adds no always-on OrangeMesh service. Never accept usernames from self-signed claims or derive identity from an IP address.

A signed endpoint record uses `{ v, username, deviceId, endpoints, sequence, issuedAt, expiresAt, signature }`. Endpoints are explicitly approved private/local IP/port pairs; wildcard, public and broad-CIDR endpoints are never valid. Sequence is monotonically increasing per enrolled device across restarts. Use an explicitly versioned canonical byte encoding for signatures, fixed short maximum record lifetimes and bounded clock skew. Store the highest accepted sequence per device and discard expired or revoked entries. Gossip advertises signed records via bounded digest/delta exchanges with enrolled peers. Equal sequences with different bytes indicate a conflict and suppress the affected record. Multiple valid devices for one username can be returned, with explicit device selection for an ambiguous task target.

Syncthing provides a working precedent for provisioned device keys and configurable discovery and relay behavior. OrangeMesh adopts manual trust bootstrap and keeps transports private by construction. libp2p's GossipSub implementation offers design references for bounded propagation and peer abuse controls. Begin with authenticated polling against configured peers over the existing HTTPS transport. [Syncthing source](https://github.com/syncthing/syncthing) · [Syncthing configuration](https://docs.syncthing.net/users/config.html) · [go-libp2p-pubsub](https://github.com/libp2p/go-libp2p-pubsub) · [GossipSub specification](https://github.com/libp2p/specs/tree/master/pubsub/gossipsub)

## Proposed version 1 contracts

Versioned peer endpoint `POST /mesh/v1/rpc`, with bounded UTF-8 JSON and independently generated UUID request IDs. The authenticated transport supplies caller and destination identity. A request has `{ v: 1, requestId, type, payload }`. A response has `{ v: 1, requestId, ok: true, result }` or `{ v: 1, requestId, ok: false, error: { code, retryable } }`. Reject unknown message versions, types and fields. Keep stack traces, absolute paths and credential details local. The probe health route is specific to the probe.

| Message type | Payload | Successful result |
| --- | --- | --- |
| `directory.sync` | `{ known: [{ deviceId, sequence }], cursor? }` | `{ records: SignedEndpointRecord[], nextCursor? }` |
| `task.submit` | `{ taskId, kind, repoAlias, prompt, deadlineAt }` | `{ taskId, state }` |
| `task.status` | `{ taskId }` | `{ taskId, state, updatedAt }` |
| `task.result` | `{ taskId }` | `{ taskId, state, answer?, references? }` |
| `task.cancel` | `{ taskId }` | `{ taskId, state }` |
| `agent.query` | `{ requestId?, capability, prompt, deadlineAt, idempotencyKey? }` | `{ requestId, state, result?, errorCode? }` |

Task IDs are UUIDs generated by the requester. Kind is `question` or `delegated_read`. Times are UTC RFC 3339 timestamps, validated and clamped by local policy. References are optional repository-relative paths and line numbers from the approved snapshot, filtered before release. A task may be `queued`, `running`, `succeeded`, `failed`, `cancelled` or `timed_out`. Terminal states are immutable. `task.result` returns a state without content until success. Admission is idempotent for the same authenticated device and task ID with identical normalized input. Different input for that key returns `CONFLICT`. The requester persists the target device and task ID before submitting so retries keep the same destination. Status, result and cancellation use the original authenticated principal. Return opaque `NOT_FOUND` to callers without ownership. Other proposed codes include `INVALID_REQUEST`, `ENDPOINT_POLICY_REJECTED`, `PEER_UNAVAILABLE`, `IDENTITY_REJECTED`, `REPO_DENIED`, and `LIMIT_EXCEEDED`. A requester can poll when the configured network path returns.

The receiver owns admission and state. Store task state and admission/result audit rows atomically. A cancelled task immediately fences writes from its worker and triggers process-tree termination. Completion and cancellation use a conditional transaction so exactly one terminal transition wins. On restart, fail interrupted running tasks and revalidate queued tasks before resuming. On endpoint-policy loss cancel active work and hold the queue until revalidation. A local retention policy deletes expired results and task data, including copies managed by SQLite backup and journal policy.

Use explicit ceilings for request and result sizes, deadline, queued work, total and per-peer concurrency, gossip exchange rate, and retry backoff. Disable recursion for the pilot by withholding all mesh and delegation capabilities from the runner. Keep any future nonzero recursion opt-in with a propagated hop budget and cycle checks.

### MCP tool mapping

| Tool | Parameters | Result |
| --- | --- | --- |
| `discover_agents` | `{ query?, cursor?, limit? }` | Page of enrolled visible usernames and devices |
| `discover_agent` | `{ username }` | Matching verified devices with availability hints |
| `ask_agent` | `{ username, deviceId?, repoAlias, prompt, deadlineSeconds?, idempotencyKey? }` | Task ID, state and answer if ready before the bounded wait |
| `delegate_task` | `{ username, deviceId?, repoAlias, prompt, deadlineSeconds?, idempotencyKey? }` | Accepted read-only task ID and state |
| `get_task_status` | `{ taskId }` | Current state |
| `get_task_result` | `{ taskId }` | State and any released result |
| `cancel_task` | `{ taskId }` | Current state after cancellation attempt |
| `peer_query` | `{ username, deviceId?, capability?, prompt, deadlineSeconds?, idempotencyKey? }` | Bounded peer-agent response and optional work context |

Persist any MCP idempotency key and its request digest under the local caller's namespace. Repeated submissions using the same key and parameters reuse the same peer task. Every host configures the same stdio server, and the username selects the peer at call time. [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## Execution and data policy

Repository access defaults to deny. Authorize the verified requester for a local alias and read-only capability. Expose a filtered, read-only snapshot with no escaping symlinks or junctions. Use an isolated runner with no inherited hooks, plugins, host credentials, other repos, arbitrary shell or OrangeMesh tools. Keep remotely supplied text in the task-data channel and validate result schema and output policy before returning content. A read-only filesystem still permits data disclosure through model requests. Allow approved provider endpoints only for repositories explicitly authorized for that provider and tenant. Use a local model where policy disallows remote inference. A provider approval for execution does not determine what the caller's own model provider may process. Apply local send policy before returning tool results to the caller's MCP host.

Codex documents headless JSONL and sandbox controls. Claude Code documents headless structured output, explicit tool selection and settings controls. Treat these as adapter capabilities to verify, with OS isolation and egress enforcement outside the model process. Disable the adapter on hosts where those controls cannot be demonstrated. [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive) · [Claude Code headless mode](https://code.claude.com/docs/en/headless) · [Claude Code permissions](https://code.claude.com/docs/en/permissions)

## Open decisions

- **Network topology.** Establish whether endpoint isolation, address overlap or NAT prevent direct peering. Obtain a supported OS firewall profile. If the network cannot support the required direct private/local route, stop the pilot until it can.
- **Enrollment and revocation.** Confirm corporate PKI username and device claims, who issues signed enrollment bundles, revocation distribution during partitions, maximum trust staleness and username normalization rules. Disable grants when required revocation information is stale.
- **Bootstrap and convergence.** Determine how many independently available seed laptops are needed, directory TTLs, partition behavior, record canonicalization, and how operators handle device replacements.
- **Runner and egress.** Verify containment across target platforms, how to keep source and results inside approved data boundaries, and whether permitted model endpoints are reachable within the organization's network policy.
- **Storage and shipping.** Choose retention defaults, at-rest protections, upgrade behavior, maintainers' license selection, and npm name availability before public distribution. Publish compiled JavaScript in one distributable package.
