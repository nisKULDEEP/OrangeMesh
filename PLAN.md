# OrangeMesh development plan

OrangeMesh lets a developer's coding agent reach a colleague's agent by verified username. A single local MCP server exposes discovery and task tools. Each laptop serves its own repository context according to local policy and is reachable only through explicitly configured private/local IP endpoints.

| Milestone | Deliverable | Exit criteria |
| --- | --- | --- |
| 0a - Local transport | Dependency-free TypeScript HTTPS probe, two pinned certificates, explicit IPv4 endpoints | Test an authenticated fixed response, an untrusted certificate, fingerprint mismatch in both directions, server IP SAN mismatch, local address absence, public-address rejection, and wildcard/broad-CIDR rejection. |
| 0a — Terminal setup | `orangemesh init`, local configuration, strict TypeScript build and npm binary | Test machine-name default, exact IP allowlist entries, invalid input, and preservation of existing settings. Install the npm tarball and exercise the binary. |
| 0b - Internal networking | Run the probe on two enrolled laptops over a routed private/local network | Demonstrate both directions on exact configured endpoints. Verify failed requests when either address disappears or changes, and capture route and firewall evidence. |
| 0c — CLI capabilities | Inventory installed versions and run local synthetic fixtures | Check headless structured output, exit codes, isolated configuration, cancellation of the process tree, read/write restrictions, and provider egress. Establish a supported OS and CLI version matrix. |
| 1a - Daemon and network policy | Foreground daemon first, then user service, CLI, per-user IPC, endpoint policy and mTLS | Same-user IPC succeeds and other users are denied. The daemon rejects public/wildcard endpoints and closes live connections when the configured local address disappears. Test each supported OS, including sleep and address churn. |
| 1a — User-level outbound session | Persistent pinned TLS session for peers that cannot receive inbound firewall rules | The restricted Windows user dials an approved listener; both peers exchange authenticated RPC over the direct full-duplex session without a public endpoint, relay, proxy, or firewall bypass. |
| 1b — Identity and discovery | Trust bundles, stable device identities, signed directory records, configured seeds and bounded gossip | Three devices converge via private seeds. Reject unknown signers, forged usernames, expired entries, stale sequences, out-of-policy endpoints and revoked devices. Exercise partition and rejoin. |
| 2a — Task lifecycle | Repository ACL, SQLite migrations, admission, status, result, cancellation and restart recovery | Stub executor completes tasks. Verify idempotency across duplicate delivery and restart, ownership checks, cancellation races, deadlines and crash recovery. |
| 2b — MCP | One stdio MCP server with seven tools and a fake-executor smoke test | Two local MCP clients use the same registration to find peers and exchange a synthetic task. Check schema errors and bounded status polling. |
| 3 — CLI adapters | Cursor, Codex, Claude Code and GitHub Copilot provider profiles behind the policy boundary | Each supported provider is selected by local executable discovery, runs with fixed no-shell arguments and bounded output, and answers from a permitted read-only workspace. Attempts to read another repo, write, run commands, invoke other agents or reach an unapproved destination fail. Verify effective controls outside of CLI help output. |
| 4 - Pilot hardening | Limits, revocation drills, failure recovery, packaging and integration coverage | Validate denied paths, queue overload, process cleanup, log redaction, restart, and address disconnect under load. Smoke-test the compiled tarball on each supported OS. |
| 5 — Additional clients | Cursor and GitHub Copilot MCP setup and interoperability | Both clients use the same stdio server and username-based tools. Consider separate execution adapters only if supported headless interfaces meet the Phase 3 controls. |

Phase 2–5 code now provides the local task store, repository ACL, MCP stdio registration, peer-agent broker, local connector protocol, provider selection for Cursor, Codex, Claude Code and GitHub Copilot, agent message journal, safe adapter boundary, output limits/redaction, restart recovery, and client configuration guidance. Phase 1 still uses configured seeds/manual bootstrap and authenticated discovery; there is no public registry or anonymous wildcard mode. Real provider execution remains operator-controlled and requires verified local controls on each supported platform.

## Onboarding contract

The onboarding UX is a pairwise request/invite/accept flow: `orangemesh join
request` creates private device material, `orangemesh pair invite` signs the
public device data locally, and `orangemesh pair accept` verifies the peer
signature and explicit fingerprint confirmation before writing transport and
daemon configuration. It never transfers private keys or grants repository
access from an IP address. See [ONBOARDING.md](ONBOARDING.md). Public-internet
NAT traversal and rendezvous are not implemented yet; the transport remains
private/VPN-only by default.

## Decisions before adding dependencies

- Phase 0 uses Node 24 and Node's built-in test runner. OpenSSL is used locally to provision test credentials. There are no runtime npm dependencies.
- Check fleet support for Node 24 during the internal-network trial. A pinned TypeScript compiler checks all source and tests and emits JavaScript for the npm CLI. Node's native TypeScript stripping is available for source-checkout commands. [Node TypeScript documentation](https://nodejs.org/docs/latest-v24.x/api/typescript.html) · [npm executable configuration](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#bin)
- Evaluate the stable MCP TypeScript server SDK against the pinned Node version and actual client handshakes before adding it in Phase 2. Keep the SDK behind the stdio adapter. [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- Start Phase 2 storage evaluation with `node:sqlite`. Check the selected Node 24 release's supported API, transaction behavior, busy handling, backup, and packaging. Evaluate another SQLite binding only if a measured requirement needs one. [Node SQLite documentation](https://nodejs.org/api/sqlite.html)
- Measure discovery with a few configured peers. Revisit gossip libraries only if bounded synchronization over the existing HTTPS transport fails the pilot's scale or convergence targets.

## Phase 0 evidence

Checked locally on Windows with Node v24.16.0, OpenSSL 3.5.6, Codex CLI 0.174.0 and Claude Code 2.1.165. Both coding CLIs advertise headless structured output. Codex advertises read-only sandboxing and a no-prompt approval policy. Claude Code advertises a configurable built-in tool set and permission modes. These are help-output observations. A live authenticated model session, effective containment, and provider behavior remain unverified. [Codex CLI reference](https://developers.openai.com/codex/cli/reference/) · [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)

The setup, configuration, loopback mTLS, identity, directory, conflict/revocation, bounded-sync, and local IPC tests pass locally (9 tests). The managed Windows sandbox returned `EPERM` when the standard test tried to spawn OpenSSL or create temporary directories; the standard `npm test` command passes on a host that permits subprocesses.

Packed `orangemesh@0.1.0-alpha.2`, installed it from the tarball into the Windows npm prefix, and verified the installed command's help, setup with an explicit agent name, and refusal to overwrite an existing config.

For each supported site/OS pair, record network profile, route interface, peer reachability in both directions, certificate verification, disconnect behavior with another interface still connected, and whether reconnect changes either address. Record sanitized outcomes and keep raw captures, credentials, and private network details outside the repository. Follow [the Phase 0 runbook](docs/network-probe.md).

## Phase 1 evidence

The local daemon, Windows named-pipe/Unix-socket IPC, Ed25519 identity and issuer enrollment, signed endpoint records, revocation, conflict handling, bounded directory sync, and mTLS peer RPC are covered by local automated tests. Three-device convergence, real cross-machine reachability, OS user ACL enforcement, and sleep/address-churn behavior still require a two- or three-laptop trial.

## Phase 2–5 evidence

The native SQLite task store has a version table, transactional admission, idempotency keys, ownership checks, bounded deadlines, cancellation, and interrupted-task recovery. The agent message store has a schema version, durable request state, idempotency, deadline handling, and restart recovery. Repository aliases are explicit and username-authorized; paths are confined with realpath checks. The local MCP server implements the eight documented tools with bounded JSON-RPC input and protocol-only stdout. Task and agent RPC now support authenticated remote operations over the existing pinned mTLS transport, with a configured peer username/device binding. The synthetic adapter, disabled production adapter, fixed-process adapter, synthetic agent connector, and process agent connector are covered by lifecycle, process-control, persistence, and mTLS tests. Remaining exit work is platform evidence: effective OS ACLs for IPC, process/filesystem/egress containment for a real connector, multi-client handshakes, three-device discovery convergence, and compiled-tarball smoke tests on each supported OS.
