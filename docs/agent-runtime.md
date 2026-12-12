# Agent runtime

The runtime provides the task boundary, local agent broker, and one local MCP registration. Repository policy is independent from communication. Add the repository and peer fields to the daemon configuration:

```json
{
  "transportConfig": "transport.json",
  "transportMode": "https",
  "identityFile": "identity.json",
  "issuerPublicKeyFile": "issuer-public.pem",
  "enrollmentFiles": ["alice.enrollment.json"],
  "taskStoreFile": "tasks.db",
  "adapter": "disabled",
  "peerUsername": "bob",
  "peerDeviceId": "device-bob",
  "repositories": [
    {
      "alias": "agent-mesh",
      "paths": [{ "name": "component", "path": "/work/example-component" }],
      "access": "read-only",
      "allowedUsernames": ["alice"]
    }
  ]
}
```

For a user-level Windows deployment where inbound firewall rules cannot be
created, configure the Mac daemon with `transportMode: "session-listener"` and
the Windows daemon with `transportMode: "outbound"`. Start the Mac daemon
first, then start the Windows MCP process; the Windows process makes the only
TCP connection and the established TLS session supports requests in both
directions.

Run the local MCP server with:

```text
orangemesh mcp daemon.json
```

The process starts the authenticated local daemon and speaks newline-delimited JSON-RPC on stdin/stdout. Register exactly this one process with a client; keep logs on stderr. `peerUsername` and `peerDeviceId` enable task submission and agent queries to the one mTLS peer configured by `transportConfig`; the peer certificate fingerprint and these identity fields must be provisioned together. The default adapter is disabled. `"adapter": "synthetic"` is available only for local protocol smoke tests and never reads a repository or runs a command.

Register the local peer-agent connector separately:

```sh
orangemesh agent providers
orangemesh agent use ~/.orangemesh/daemon.json codex /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json cursor /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json claude /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json copilot /absolute/path/to/project
orangemesh agent use-command ~/.orangemesh/daemon.json provider /absolute/path/to/provider /absolute/path/to/project text --verified --prompt {prompt}
orangemesh agent register ~/.orangemesh/daemon.json bridge /absolute/path/to/codex-bridge --verified
```

The selected provider is a local process. OrangeMesh discovers the selected
headless CLI and routes each peer question using descriptions of repositories
authorized for that peer. The selected alias is validated locally, and separate answering calls run without a shell in each configured path. Invalid or unclear selections
return a fallback. Provider execution parses bounded output and stores
incoming/outgoing agent messages in local native SQLite. The lower-level bridge connector instead
receives one bounded JSON query on stdin and returns one JSON answer on stdout.
Both paths apply capability and deadline policy and send queries through the
authenticated peer session.

The eight tools are `discover_agents`, `discover_agent`, `peer_query`, `ask_agent`, `delegate_task`, `get_task_status`, `get_task_result`, and `cancel_task`. `peer_query` requires a verified peer username and prompt but no repository alias. Task tools require a verified `username`, plus a repository alias and prompt. Both paths are bounded, persisted in Node 24's native SQLite, and owned by the authenticated local or remote device.

Register projects interactively with `orangemesh repo add`, or provide repeated
`--path` and `--path-name` options as described in [the multi-path guide](multi-path-repository-config.md). Use `orangemesh repo list` and
`orangemesh repo remove <alias>` to manage them. Restart the daemon after edits.
An onboarding-generated configuration may start with `"repositories": []`.
That permits peer discovery and connection setup while keeping all repository
operations denied. Add a rule only after the local absolute path and allowed
verified usernames have been approved.

The task adapter interface receives an already-authorized repository root and cannot receive a command, executable, environment, credential, or arbitrary path. A locally configured `"adapter": "process"` can use `adapterExecutable`, fixed `adapterArguments`, and a clean `adapterEnvironment`, but requires `adapterControlsVerified: true`; that flag is an operator assertion that OS filesystem, process, and provider-egress controls have been independently verified. The runtime validates and redacts adapter output, limits references, recovers interrupted tasks, and returns stable protocol error codes.

For client onboarding, configure one local stdio MCP server with the `orangemesh mcp daemon.json` command. Do not expose it on TCP, add a public discovery service, or add a wildcard endpoint. Keep the daemon JSON, identity, enrollments, token, database, and repository paths outside the repository.

Router instructions and working directories are not an OS isolation boundary. Independently verify filesystem, process, and egress controls for both provider calls. The lower-level process bridge and synthetic connectors do not use repository routing.
