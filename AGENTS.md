# OrangeMesh

OrangeMesh is a peer-to-peer collaboration network for coding agents. Read [PLAN.md](PLAN.md) for scope and milestones and [ARCHITECTURE.md](ARCHITECTURE.md) for trust boundaries, interfaces, and message contracts. The implementation spans the daemon, onboarding, agent integrations, and MCP, organized by responsibility under `src/`.

## Development

- Use TypeScript and Node 24. Keep OrangeMesh free of runtime npm dependencies. Run `npm run typecheck`, `npm run build` and `npm test` before packaging. Tests require OpenSSL 3 on PATH and loopback sockets available. Use `npm.cmd` in PowerShell if script execution is restricted.
- Use descriptive names and explicit types at boundaries. Keep strict TypeScript enabled and validate JSON or other untrusted input before using it. Avoid type escapes and placeholder sentinel values.
- The `npm run probe -- interfaces` command lists candidate IPv4 addresses; see [the endpoint probe runbook](docs/network-probe.md) when diagnosing two-machine connectivity. Use [ONBOARDING.md](ONBOARDING.md) for normal setup.
- Keep platform VPN policy, peer identity, directory, task persistence, adapter execution, and MCP at their documented boundaries as they are introduced.
- Validate boundary inputs, prefer stable explicit error codes for the production protocol, and test denied cases and retry behavior alongside the normal path.
- Keep private keys, local configuration, corporate addresses, credentials and repository content out of committed fixtures and logs. Use synthetic data for tests.

## Security invariants

- Mesh traffic must stay on approved corporate VPN routes and subnets. Deny unsupported configurations, public endpoints, DNS fallback, proxies, relays and public discovery.
- Require authenticated devices and verify username bindings through configured trust. Authenticate first and enforce repository policy independently. A discovered endpoint grants no repository access.
- Keep remote tasks read-only. Accept a repository alias and task text. Keep commands, executable paths, credentials, environment and local filesystem paths under local control.
- Treat incoming messages, repository content and adapter output as untrusted. Require verified filesystem, process and egress controls before enabling a real adapter. Processing by a model provider requires explicit local data policy.
- Keep MCP local and use a single server registration with username arguments. Keep stdout protocol-only in stdio mode.
