# OrangeMesh pairwise onboarding

For the complete current workflow—including prerequisites, installation,
repository registration, provider setup, a two-person invite/accept example,
and a first peer question—follow the [README setup guide](README.md#before-you-start).
The steps below clarify pairing and advanced options.

## Pairing and network requirements

Each device needs Node 24.12+ and below 25, OpenSSL 3, the same OrangeMesh build,
and an explicitly reachable private/local IPv4 route. Use `orangemesh probe
interfaces` to inspect candidate addresses. Agree on one TCP port and verify
that the network and firewall allow the connection. Use `https` on both devices
when both can accept inbound traffic, or `session-listener` on the inbound
listener and `outbound` on the other device.

Each person runs `orangemesh join request` using their own username, IP, port,
and transport mode, followed by `orangemesh pair invite`. Exchange the resulting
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
cd /path/to/AFS
orangemesh repo add --description "Finance and approval workflows"
orangemesh repo list
orangemesh agent use codex
```

The registered directory, paired username, and folder-name alias are defaults;
see `orangemesh --help` for `--name`, `--allow`, and other options. Restart the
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
