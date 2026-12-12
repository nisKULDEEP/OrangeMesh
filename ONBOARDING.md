# OrangeMesh pairwise onboarding

For the complete current workflow—including prerequisites, installation,
repository registration, provider setup, a two-person invite/accept example,
and a first peer question—follow the [README setup guide](README.md#before-you-start).
The [second-device checklist and setup-agent procedure](README.md#second-device-checklist-and-instructions-for-setup-agents) lists the exact information, files, and recovery steps. The steps below clarify pairing and advanced options.

## Pairing and network requirements

Each device needs Node 24.12+ and below 25, OpenSSL 3, the same OrangeMesh build,
and an explicitly reachable private/local IPv4 route. Use `orangemesh probe
interfaces` to inspect candidate addresses. Agree on one TCP port and verify
that the network and firewall allow the connection. Use `https` on both devices
when both can accept inbound traffic, or `session-listener` on the inbound
listener and `outbound` on the other device.

Each person runs `orangemesh join request` using their own username, IP, port,
and transport mode. For different routed private/VPN networks choose option 3;
the choice does not configure the route. Then run `orangemesh pair invite`.
Exchange the resulting
public `pair-invite.json` files, save each received file under a different name,
and run `orangemesh pair accept /path/to/peer-invite.json` on each machine.
Verify the displayed certificate fingerprint independently before typing it to
confirm. Both devices must accept; an invitation alone does not complete pairing.
The invitation command's `Peer fingerprint` label displays the **local**
invitation's fingerprint.

The generated `daemon.json` starts with `repositories: []` and a disabled task
adapter. The pairwise configuration stores one configured peer. Register each
repository on the machine that will answer questions:

```sh
orangemesh repo add --interactive
orangemesh repo list
orangemesh agent use codex
```

Enter the alias, display name, description, one or more named paths, and allowed peers.
For non-interactive registration, see [the multi-path guide](docs/multi-path-repository-config.md). Restart the
running runtime after configuration changes. The repository owner must approve
which peer may access each repository and verify the provider's filesystem,
process and egress controls.

For the listener/outbound first test, start `orangemesh daemon` on the listener,
then run `orangemesh peer ask <listener-username> "<question>"` on the outbound
peer. The one-shot command starts its own runtime; stop any local daemon or MCP
process before running it. Use only one local runtime at a time. For MCP client
setup, see [client registration](docs/client-registration.md).

## Other connector and bootstrap options

Built-in providers can be selected with `orangemesh agent use codex`, `cursor`,
`claude`, or `copilot`. The selected provider configuration replaces the previous
one. For a fixed custom CLI, use:

```sh
orangemesh agent use-command provider-name /absolute/path/to/provider /absolute/path/to/project text --verified --prompt {prompt}
```

The fixed arguments must contain exactly one `{prompt}`. This provider connector
uses repository routing. A lower-level `agent register` process bridge and the
synthetic connector use their own protocol and do **not** use the repository
router; see [the runtime guide](docs/agent-runtime.md).

The administrative `pair create` / `join apply` bundle flow remains available for
existing setups. It is separate from the pairwise invitation flow documented in
the README.

## Local files and private keys

The default configuration directory is `~/.orangemesh` on macOS/Linux and
`%USERPROFILE%\.orangemesh` on Windows. Share only the public invitation through
an approved channel. Never send `identity.json`, `local.key`, local daemon tokens,
provider credentials, or repository files as part of pairing. An IP address alone
does not authorize access. Public internet discovery, NAT traversal, and relays
are not supported.

## Routed VPN verification and reconnect

After pairing, run `orangemesh route check` on both devices. Confirm the selected
OS interface is approved for the peer IP. This command checks configured IPs,
certificate IP SANs and fingerprints, the port value, and the selected route's
interface; it does not prove the port is reachable or enforce corporate policy.
Follow [the network probe](docs/network-probe.md) for an authenticated TCP check.

A disconnect may interrupt in-flight work. Existing pairing files remain in
place; the session reconnects or listener rebinds when the same configured IP
and port are available again. If either IP changes, its certificate IP SAN no
longer matches. The current CLI requires a fresh certificate and invitation,
mutual re-pairing, and re-registration of repositories. There is no in-place
IP rotation command: securely back up each `.orangemesh` directory, then run
`join request`, `pair invite`, and mutual `pair accept` again. Keep the backup
private because it contains keys. Do not silently change the signed endpoint or
copy old private keys between devices.
