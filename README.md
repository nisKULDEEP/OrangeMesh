# OrangeMesh

OrangeMesh is an open-source, peer-to-peer collaboration network for local
coding agents. It lets a developer ask a verified colleague's local agent
about project context or request approved, read-only repository work—without
creating a shared communication repository and without putting credentials or
private keys in the mesh.

This release is `1.0.0-beta.1`. The protocol and package are usable for
private-LAN or corporate-VPN pilots. Public-internet discovery, NAT traversal,
relays, and anonymous peers are intentionally not supported. See the [release
readiness notes](PLAN.md) before deploying beyond a controlled pilot.

## What it provides

- Pairwise device onboarding with signed invitations and independently
  verified certificate fingerprints.
- Mutual TLS with pinned peer certificates and explicit private/local endpoint
  allowlists.
- A per-user local daemon and MCP stdio server for Cursor, Codex, Claude Code,
  and GitHub Copilot integrations.
- Local provider selection. Provider credentials, workspaces, and executable
  paths stay on the device running that provider.
- Username-bound peer queries and repository aliases with deny-by-default ACLs.
- Read-only task boundaries, bounded inputs/outputs, cancellation, durable
  SQLite state, and restart recovery.
- Streamed agent output over the authenticated session: bounded chunks are
  forwarded while the provider runs, a five-minute idle timer slides on each
  chunk, and a 29-minute default request deadline avoids clock-skew failures.

## Project structure

- `src/network/` — endpoint validation and connectivity diagnostics.
- `src/mesh/` — identity, daemon, discovery, and peer transport.
- `src/runtime/` — agent runtime, tasks, repositories, and MCP.
- `src/adapters/` — local execution boundaries.
- `src/cli.ts` and `src/onboarding.ts` — command-line entry point and pairing.
- `docs/` — operational and integration guides.

## Security model

OrangeMesh is not an identity provider, VPN, relay, or public service. It
assumes an operator-approved private route already exists and adds application
authentication and authorization on top of it.

1. Each device creates and keeps its private identity and TLS key locally.
2. Pairing exchanges public material only. The operator verifies the peer's
   certificate fingerprint through a separate trusted channel.
3. The transport requires mutual TLS 1.3 and a pinned peer certificate.
4. Endpoint policy allows only explicitly configured private/local addresses;
   public endpoints, wildcard addresses, broad CIDRs, DNS fallback, proxies,
   and relays are rejected.
5. The verified peer identity is checked separately from endpoint reachability.
   Knowing an IP address does not grant repository access.
6. Repository access is deny-by-default and separately authorized by verified
   username, repository alias, and local policy.
7. Remote work is read-only by contract. Commands, executable paths,
   credentials, environment variables, filesystem paths, and provider egress
   remain under local control.
8. Incoming prompts, repository content, provider output, and streamed chunks
   are treated as untrusted data and are validated and bounded at each
   boundary.

The local MCP server uses stdio and per-user IPC. Its stdout is reserved for
JSON-RPC; diagnostics are kept off the protocol stream. Private keys,
credentials, repository contents, and corporate network details must never be
committed to a repository or copied into an invitation.

Read [SECURITY.md](SECURITY.md) for vulnerability reporting and deployment
limitations. This project does not claim that a provider CLI's advertised
sandbox is equivalent to independently verified OS containment; production
provider execution requires local controls and policy review.

## Requirements

- Node.js `24.12.x` through `<25`.
- OpenSSL 3 for local certificate/test setup.
- A private LAN or approved corporate VPN route between explicitly configured
  peers.
- A supported local provider CLI for agent queries, or the synthetic connector
  for a smoke test.

OrangeMesh has no runtime npm dependencies. TypeScript and its Node typings
are development dependencies only.

## Install from a tarball

```sh
npm install --global ./orangemesh-1.0.0-beta.1.tgz
orangemesh --help
```

For a source checkout:

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack
```

Verify the SHA-256 digest of a tarball through a separate trusted channel
before installing it on another device.

For normal setup, follow [the pairwise onboarding guide](ONBOARDING.md).
The `init` and `probe` commands are endpoint diagnostic tools; `init`
creates a probe configuration, not the daemon configuration used by normal
operations.

## CLI command reference

Run `orangemesh --help` for this list from the installed package.

```text
orangemesh init [config.json]
orangemesh probe interfaces
orangemesh probe listen [config.json]
orangemesh probe ping [config.json]
orangemesh identity generate [username] [identity.json]
orangemesh identity enroll [identity.json] [issuer-key.pem] [enrollment.json]
orangemesh identity issuer-generate [issuer-key.pem] [issuer-public.pem]
orangemesh join request
orangemesh join apply [bundle.json] [orangemesh-directory]
orangemesh pair invite [orangemesh-directory]
orangemesh pair accept [peer-invite.json] [orangemesh-directory]
orangemesh pair create [request-a.json] [request-b.json] [issuer-key.pem] [issuer-public.pem] [output-directory]
orangemesh agent providers
orangemesh agent use [cursor|codex|claude|copilot] [workspace]
orangemesh agent use-command [name] [executable] [workspace] [text|json|codex-jsonl] --verified [args...]
orangemesh agent register [name] [executable] --verified
orangemesh agent register-synthetic [name]
orangemesh agent disable
orangemesh peer ask [username] [prompt]
orangemesh logs [--tail N]
orangemesh messages [--limit N] [--content]
orangemesh blocks
orangemesh block [username] [deviceId]
orangemesh unblock [username] [deviceId]
orangemesh daemon
orangemesh mcp
```

Operational commands use the per-user default configuration at
`~/.orangemesh/daemon.json` (on Windows, `%USERPROFILE%\.orangemesh\daemon.json`).
This keeps normal commands short and consistent across macOS and Windows.
Older commands that include an explicit `daemon.json` path remain supported
where applicable for compatibility.

`logs` prints the local `.log` files beside the selected configuration and
defaults to the last 200 non-empty lines per file. It redacts common token
patterns, but logs can still contain sensitive operational data; inspect and
redact them before sharing. SQLite databases are intentionally not printed by
this command. `messages` reads the local SQLite agent journal and prints
request metadata by default; add `--content` only when the prompt and result
are safe to display. `block` and `unblock` persist a verified peer username, with an
optional device ID, in `blockedPeers` in the daemon configuration. Restart the
daemon after changing the block list. Blocking denies configured task and
agent routing in both directions; it does not delete pairing keys or revoke a
certificate.

## Pair two devices

Use the documented pairwise flow:

```sh
orangemesh join request
orangemesh pair invite ~/.orangemesh
orangemesh pair accept ./peer-invite.json ~/.orangemesh
```

The exact exchange, fingerprint verification, transport modes, firewall
requirements, and reconnect procedure are in [ONBOARDING.md](ONBOARDING.md).
Never share `local.key`, private identity files, daemon tokens, or provider
credentials.

## Select a local coding agent

Selection is independent on every device. The workspace is local and is never
sent to the peer:

```sh
orangemesh agent providers
orangemesh agent use codex /absolute/path/to/project
```

Built-in profiles cover Cursor, Codex, Claude Code, and GitHub Copilot. A
custom fixed-argument provider can be registered with `agent use-command`.
Restart the local daemon after changing the provider.

## Query a peer

```sh
orangemesh peer ask colleague-username \
  "What project are you working on?"
```

The response is produced by the colleague's selected local provider. A
successful network exchange does not imply repository permission, model
service access, or authorization to execute local commands.

## Development and scope

The implementation is organized into transport, identity/directory, agent and
task broker, MCP, and adapter phases. Read [ARCHITECTURE.md](ARCHITECTURE.md)
for trust boundaries and message contracts, [PLAN.md](PLAN.md) for the current
exit criteria, and the phase README files for focused runbooks.

Current pilot limitations include incomplete multi-OS containment evidence,
three-device convergence testing, sleep/address-churn testing, and provider
egress verification. Treat the beta release accordingly.

## License

MIT. See [LICENSE](LICENSE).
