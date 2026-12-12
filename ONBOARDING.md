# OrangeMesh pairwise onboarding

This is the platform-neutral onboarding flow for Windows and Mac. The same
TGZ package is installed on every device. There is no company-wide issuer in
this flow: each device generates its own identity, signs its own invitation,
and each peer approves the other peer once.

## Requirements

- Node 24.12+ on the Node 24 line
- OpenSSL 3 on `PATH` for the local TLS certificate
- A reachable private/VPN IPv4 path for the current transport implementation
- An approved channel for exchanging public invitation files

Install the same package on every device:

```sh
npm install --global ./orangemesh-1.0.0-beta.1.tgz
```

On Windows PowerShell, use `npm.cmd` if required by script execution policy.

## Pair two devices

On each device, run:

```sh
orangemesh join request
orangemesh pair invite
```

Enter the verified display/agent name, that device's own private/VPN IPv4
address, port `43137`, and a compatible transport mode. Use `session-listener`
on the device that accepts inbound traffic and `outbound` on the other device.
The request does not ask for or contain the peer's endpoint.

Exchange only the generated public files:

```text
<device>/.orangemesh/pair-invite.json
```

On each device, run the command against the other device's invitation:

```sh
orangemesh pair accept ./peer-pair-invite.json
```

The command displays the peer username, device ID, and public-key fingerprint.
Verify that fingerprint through a separate trusted channel, then type the
fingerprint to approve the pairing. The command writes a local `pair.json`,
transport configuration, and daemon configuration.

Start the daemon:

```sh
orangemesh daemon "$HOME/.orangemesh/daemon.json"
```

On Windows PowerShell:

```powershell
orangemesh daemon "$env:USERPROFILE\.orangemesh\daemon.json"
```

Register the one local MCP server with the coding client:

```json
{
  "mcpServers": {
    "orangemesh": {
      "command": "orangemesh",
      "args": ["mcp", "/home/alice/.orangemesh/daemon.json"]
    }
  }
}
```

The generated configuration starts with repository access denied
(`repositories: []`). Add an explicit local repository rule only after its
path and the allowed peer username have been approved. The default adapter is
disabled.

## Select the local agent provider

Communication is independent from repository configuration. Select a provider
on each device after verifying its executable, workspace, model permissions,
filesystem controls, and provider egress policy:

```sh
orangemesh agent providers
orangemesh agent use ~/.orangemesh/daemon.json codex /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json cursor /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json claude /absolute/path/to/project
orangemesh agent use ~/.orangemesh/daemon.json copilot /absolute/path/to/project
```

The command replaces the previous local connector configuration. Restart the
OrangeMesh daemon after changing providers. Cursor and Claude Code use their
headless JSON modes; Codex uses headless JSONL, a read-only sandbox, and a
non-interactive approval policy; Copilot uses its non-interactive response
mode. Verify the provider's local login and filesystem/egress controls before
enabling it. Credentials remain in the local provider installation and are
never included in peer messages.

For another installed provider, use a fixed command profile. The argument list
must contain exactly one `{prompt}` placeholder and no shell syntax:

```sh
orangemesh agent use-command ~/.orangemesh/daemon.json provider-name /absolute/path/to/provider /absolute/path/to/project text --verified --prompt {prompt}
```

The provider must print only its answer to stdout. `codex-jsonl` is also
available when the provider emits Codex-style JSONL events.

For a provider that already implements the OrangeMesh bridge protocol, use the
lower-level process connector:

```sh
orangemesh agent register ~/.orangemesh/daemon.json bridge /absolute/path/to/codex-bridge --verified
```

For protocol smoke work only, use the built-in connector:

```sh
orangemesh agent register-synthetic ~/.orangemesh/daemon.json synthetic
```

This writes `agent.json` beside the daemon configuration and stores local
message state in `agent-messages.db`. It does not create repository access.
The connector receives one JSON request on stdin and must return one bounded
JSON response on stdout. The `peer_query` MCP tool sends `question` or
`work-context` requests to the paired peer's connector.

For a one-shot CLI query when no persistent daemon is already running:

```sh
orangemesh peer ask ~/.orangemesh/daemon.json niskuldeep "What project are you working on?"
```

## Private-key rule

Never exchange `identity.json` or `local.key`. They contain private keys and
remain on the device that created them. A public invitation contains the
device public key, certificate, endpoint candidate, and a signature made by
the device identity key. An IP address alone never authorizes a connection.

## Internet limitation

The current transport intentionally accepts only private, local, or VPN IPv4
addresses. It does not yet implement internet NAT traversal, rendezvous, or
relay fallback. The pairwise identity model is now in place; public-internet
connectivity requires a separate transport addition such as authenticated
endpoint discovery plus direct hole-punching, with relay behavior explicitly
designed and approved.
