# OrangeMesh

OrangeMesh connects two developers' local coding agents over an approved private
network. A teammate can ask a question about your work, and your selected agent
can answer from a repository you explicitly register for that teammate.

This is a **beta pilot**. The current pairwise configuration connects one peer at
a time. It uses private/local IPv4 or a corporate VPN; public internet discovery,
NAT traversal, and relays are not supported. Multi-device operation and provider
containment still need real-world validation. See [SECURITY.md](SECURITY.md) and
[PLAN.md](PLAN.md).

## Before you start

Both developers need:

- Node.js **24.12 or newer, but below 25**, npm, Git, and OpenSSL 3 on `PATH`.
- The same OrangeMesh build and an approved private LAN or corporate VPN route.
  The listener must be reachable on the chosen TCP port (examples use `43137`).
- A unique username, a way to exchange public invitation files, and a separate
  trusted channel to verify certificate fingerprints.
- A supported local coding-agent CLI, installed and authenticated, on any
  machine that will answer questions. Built-in profiles support Codex, Cursor,
  Claude Code, and GitHub Copilot. Verify the executable, model access,
  filesystem and network controls, and your organization's data policy.
- A local checkout of each repository that the owner wants to share, containing
  the source code and any PRDs, design decisions, and instructions the agent
  should use. **Pairing alone does not grant repository access.** Each answering
  developer must register their repositories after pairing.

OrangeMesh uses the current checkout, including uncommitted and untracked files
that the agent can read. If a decision exists only in a private conversation,
OrangeMesh cannot be relied on to know it. Put agreed context in the repository.
`AGENTS.md` or other project documentation is useful; a repository can still be
registered without it.

## Second-device checklist and instructions for setup agents

Use this checklist on **each device**. An AI agent helping with setup should
inspect the local state first, ask the person for missing values, and wait for
their answers or for the other person to exchange an invitation. Do not invent
usernames, IPs, fingerprints, access permissions, or assume a connection exists.

### Information and access needed

- [ ] **OrangeMesh source or package:** access to this public GitHub repository
  or an approved tarball. A GitHub account is not required to clone a public
  repository; it is needed if the source is private or the hosting service
  otherwise requires authentication. Both devices must use the same tested
  commit/build. Confirm with `git rev-parse HEAD` in a source checkout; an older
  tarball may have the same version number.
- [ ] **Local prerequisites:** Node.js 24.12+ and below 25, npm, Git and OpenSSL
  3; an authenticated, supported coding-agent CLI on each device that will
  answer questions; and an MCP-capable client if the person wants to ask from
  their coding assistant. Verify provider login and approved filesystem and
  egress controls on the answering device.
- [ ] **Each person's OrangeMesh username:** a local name selected during
  `join request`. Obtain the other person's exact username so it can be
  recognized in the invitation and used in queries and repository access rules.
  It need not be a GitHub username. Pairing authenticates the locally confirmed
  device keys; it does not independently prove a person's corporate identity.
- [ ] **Network settings:** each device's own private/VPN IPv4 address, a
  reachable approved route between the devices, the same TCP port (default
  `43137`), the selected interface, and firewall permission. Agree which device
  is `session-listener` and which is `outbound`, or use `https` on both when
  both accept inbound connections. Do not use public IPs or a relay. Obtain
  network approval and ask the other person for their endpoint if needed.
- [ ] **Public invitations and fingerprints:** each device creates its own
  identity and `pair-invite.json`. Exchange the two invitation files through an
  approved channel. Each person separately communicates their own SHA-256 TLS
  certificate fingerprint through a second trusted channel; compare that value
  with the fingerprint displayed when accepting their invitation. The invitation
  already contains the public identity key, public TLS certificate, endpoint,
  port and mode; no separate public-key file is normally needed. Fingerprints
  copied only from the invitation do not provide independent verification.
- [ ] **Repository access on the answering machine:** the owner registers the
  local project path(s), descriptions, and the requester's exact OrangeMesh
  username. The requester does not need a backend checkout or the owner's local
  path. Pairing alone does not authorize repository access.

### What is created locally and what to exchange

| Item | Created on | Action |
| --- | --- | --- |
| `identity.json`, `local.key` | Each device during `join request` | Private identity and TLS key. Keep on that device; never send them or paste their contents into an AI chat. |
| `local.pem`, `join-request.json` | Each device during `join request` | Local certificate and request material. The pairwise flow uses them locally; the signed invitation carries the public material needed by the peer. |
| `pair-invite.json` | Each device during `pair invite` | Public signed invitation. Send to the intended peer over an approved channel. Treat usernames, device IDs and private-network addresses in it as operational information. |
| SHA-256 certificate fingerprint | Shown during local setup/invitation | Communicate your own fingerprint separately and verify the peer's displayed fingerprint against their independently supplied value. |
| `pair.json`, `peer.pem`, `peer.sha256`, `transport.json`, `daemon.json` | Each device during successful `pair accept` | Created **locally** from the two invitations and local identity. Do not ask the peer for their `pair.json` or copy theirs over. |
| Daemon token, agent config, provider/GitHub credentials | Local device | Keep local. Never exchange tokens, credentials or private keys as pairing artifacts. |

The output of `pair invite` currently labels the local fingerprint as `Peer
fingerprint`. It is the fingerprint of the invitation's **owner**. When accepting
the other person's invitation, the command displays that other person's
fingerprint for independent confirmation. Invitations expire after 15 minutes;
coordinate the exchange promptly. If one is expired or mismatched, stop and
coordinate a fresh invitation; do not bypass verification.

### Agent procedure when setup information or files are missing

1. **Inspect, don't overwrite.** Check installed tool versions, the checked-out
   commit, candidate interfaces and whether the local `.orangemesh` directory
   has already been initialized. Check file presence without printing the
   contents of private keys, tokens, identity files, or credentials. On macOS/
   Linux the directory is `~/.orangemesh`; on Windows it is
   `%USERPROFILE%\.orangemesh`.
2. **Ask the local person** for their intended OrangeMesh username and their
   selected private/VPN IPv4 address. Ask both people to agree on port, transport
   roles and an approved route. Do not choose a VPN address or open firewall rules
   based solely on a guess.
3. If local initialization has not begun, guide the person through
   `orangemesh join request` and `orangemesh pair invite`. If local identity or
   request files already exist, do not run initialization blindly: it refuses to
   overwrite them. Preserve existing files and determine whether the existing
   request can be finished. An incomplete or expired setup may require a
   carefully backed-up reset; ask the local person before moving or replacing
   any existing configuration.
4. **If the peer invitation is missing**, ask the local person to contact the
   intended peer and obtain that peer's `pair-invite.json` through an approved
   channel. Have each person independently share their own fingerprint over a
   separate trusted channel. Never ask either person for their private key,
   `identity.json`, daemon token, or another person's `pair.json`.
5. **If local `pair.json` is missing and setup is otherwise complete**, run
   `orangemesh pair accept /path/to/peer-pair-invite.json` against the received
   invitation. The person must verify and enter the independently confirmed
   peer fingerprint. Each peer must accept the other's invitation on their own
   device. If a prior acceptance partially created files or reports that files
   already exist, stop and investigate; do not delete or overwrite them blindly.
   `pair.json` is generated by this step; it is not downloaded from the peer.
6. Verify local `pair.json`, `transport.json`, and `daemon.json` exist; run
   `orangemesh route check` and confirm the shown interface is approved. The
   route check alone does not establish that the peer is online or the port is
   reachable. On the answering device, register permitted repository paths and
   select a provider. Start the listener and perform the first peer question as
   described below. Check that the answer reports a successful state and relevant
   repository context; report failures rather than claiming the peers connected.

A CLI command, an MCP server and a standalone daemon each start a local runtime.
Run only one at a time per device/configuration. For Claude or another coding
client, finish pairing first and use the local MCP registration in step 6 below;
client availability and permissions must be checked on that device. A real
cross-device VPN and client integration test is still required for each setup.

## 1. Install on both machines

Clone the repository and build the same commit on both machines:

```sh
git clone https://github.com/nisKULDEEP/OrangeMesh.git
cd OrangeMesh
node --version
npm --version
openssl version
npm ci
npm run build
npm test
npm pack
npm install --global ./orangemesh-1.0.0-beta.1.tgz
orangemesh --help
```

`npm pack` creates the tarball from the source in your checkout. If you received
an already-built tarball instead, verify its SHA-256 through a separate trusted
channel and run the `npm install --global` and `orangemesh --help` commands.
Do not assume an older tarball with the same version contains later changes.
On Windows PowerShell, use `npm.cmd` if script execution policy blocks `npm`.

If `orangemesh` is not found, ensure npm's global executable directory is on
`PATH`. Confirm the new commands are present with `orangemesh --help`; this
guide requires a build that includes `repo add`.

## 2. Pair the two devices

The example below has **Owner** as the repository owner/listener and **Peer**
as the teammate who will ask a question. Replace usernames and IP addresses with
your own. Both peers must use the same TCP port. Use the private IP shown by:

```sh
orangemesh probe interfaces
```

On **each** device, initialize a local identity:

```sh
orangemesh join request
```

Example prompts on Owner's machine (values are examples, not usable addresses):

```text
Verified username [computer-name]: Owner
Network: 1) Same private LAN  2) Same VPN network  3) Different routed private/VPN networks [1]: 3
This machine private/local IPv4 address: <Owner-private-IP>
Peer TCP port [43137]: 43137
Transport mode [https] (https/outbound/session-listener): session-listener
```

Peer enters `Peer`, her own private IP, the same port, and `outbound` as the
transport mode. Alternatively, choose `https` on both machines if both can accept
inbound connections. The two machines must not use the same IP.

Option 3 covers distinct routed private/VPN networks; selecting it does not configure or approve a route. Each device then creates its own signed public invitation:

```sh
orangemesh pair invite
```

Example output:

```text
Created signed pair invitation for Owner
Send only this public file to the peer: <home>/.orangemesh/pair-invite.json
Peer fingerprint: <Owner's certificate fingerprint>
```

Despite the output label `Peer fingerprint`, this is the **local** device's
fingerprint in its invitation. Exchange the two `pair-invite.json` files through
your approved channel. Save the received file under a different name so it does
not overwrite your own invitation. On each device, accept the **other** file:

```sh
orangemesh pair accept /path/to/peer-pair-invite.json
```

The command displays the peer username and fingerprint and asks you to type the
fingerprint. Verify it with the other person over a separate trusted channel
first. Example output after successful confirmation:

```text
Paired Owner with Peer
Start with: orangemesh daemon <home>/.orangemesh/daemon.json
```

Keep `identity.json`, `local.key`, daemon tokens, and provider credentials
private. Each person must complete acceptance. Pairing creates a local daemon
configuration with an empty repository list. It currently configures **one
peer**, rather than a multi-peer contact list. For additional detail and other
onboarding options, see [ONBOARDING.md](ONBOARDING.md).

### Check the routed connection

After both peers accept the invitations, run `orangemesh route check` on each
machine. It checks the configured local and peer IPs, certificate IP SANs and
fingerprint, configured port, and OS-selected interface. Confirm the displayed
interface is the approved VPN/private route. This check does not prove TCP
reachability, firewall permission, or organizational policy compliance. Use the
[network probe](docs/network-probe.md) to check authenticated TCP reachability.
The command reports a snapshot and does not enforce routing changes continuously.

A brief VPN outage can interrupt requests. The persistent session retries after
the original configured addresses return; listener rebinding also requires the
same local IP and port to become available. Pairing files are not deleted. If a
VPN IP changes, the pinned IP certificate and invitation are no longer valid:
create a new certificate and invitation and re-pair both sides. The current CLI
has no automatic IP-update flow: securely back up each existing `.orangemesh`
configuration, initialize and pair again, and re-register repositories. Never
exchange the backup or its private keys. See [ONBOARDING.md](ONBOARDING.md).

## 3. Register the repositories you want to answer from

On the **owner's machine**, use interactive setup:

```sh
orangemesh repo add
```

Enter a project alias, display name, description, each path's label and local
directory, and the allowed peer usernames. For automation, pass repeated paths
and matching path names explicitly:

```sh
orangemesh repo add --name sample-project --display-name "Sample Project" \
  --description "Two related components" \
  --path /work/component-one --path /work/component-two \
  --path-name component-one --path-name component-two \
  --allow peer-user
orangemesh repo list
orangemesh repo remove sample-project
```

Use values appropriate to your machine; the example names and paths are not
built in. Each directory is authorized independently, and no common parent is
added. `repo add` with no options prompts for the configuration; `--interactive` can also be used explicitly. For a one-path
non-interactive shortcut, `repo add /path/to/project --name project-one --allow
peer-user` remains available. `--allow` may be repeated. Restart the daemon or
MCP process after changes. Removal affects configuration only.

Existing one-root configurations continue to work and are normalized in memory.
The next successful `repo add` or `repo remove` writes them in the new `paths`
format while preserving allowed users. Back up your configuration before editing.
See [multi-path configuration](docs/multi-path-repository-config.md).

## 4. Select the answering agent

On **Owner's machine**, install and authenticate a supported provider CLI,
then select it:

```sh
orangemesh agent providers
orangemesh agent use codex
```

`agent providers` displays detected executables. Example confirmation:

```text
Saved local agent connector configuration to <home>/.orangemesh/agent.json
```

Substitute `cursor`, `claude`, or `copilot` if appropriate. The command replaces
the previous connector; restart a running daemon or MCP process afterward.
For the provider question flow, OrangeMesh chooses the answering workspace
from the registered repositories. See [the runtime guide](docs/agent-runtime.md)
for custom provider and process bridge options.

## 5. Start the listener and ask a question

On **Owner's listener machine**, start OrangeMesh and keep it running:

```sh
orangemesh daemon
```

Expected startup message:

```text
OrangeMesh daemon started with peer routing and local agent connector
```

On **Peer's outbound machine**, with no local OrangeMesh daemon or MCP process
already running, ask the paired username:

```sh
orangemesh peer ask Owner "How does sample-project work?"
```

`peer ask` starts its own temporary local runtime and prints a JSON record. An
illustrative successful result contains fields like:

```json
{
  "state": "succeeded",
  "result": {
    "answer": "The approval flow is described in docs/approvals.md ...",
    "context": { "repository": "project-one", "branch": "feature/approvals", "status": "working tree clean" }
  }
}
```

Actual answers, fields, branch and worktree state vary. If the agent can't select
an authorized repository, it responds asking for a project or for the owner to
register and authorize one. If the repository doesn't establish the answer, the
agent is instructed to say so. If a request returns `"state": "failed"`, inspect
its error code and the local provider/daemon diagnostics rather than treating it
as an answer.

The provider call has two stages: an agent selects an alias using the question
and descriptions visible to that peer; OrangeMesh verifies that alias against
local access rules; the answerer runs separately in each configured path of the
selected project. Answers are returned after all paths finish rather than streamed.
Routing is model-based and may be uncertain or wrong. Provider prompts and working
directories are **not** filesystem or network isolation; enforce and verify those
controls independently. The lower-level process bridge and synthetic connector do
not use this repository router.

For a reverse test, stop the one-shot client, run the responder on its paired
transport, and start a one-shot query on the other side. `daemon`, `peer ask`,
and `mcp` each start a local runtime; avoid running more than one on the same
machine and configuration. Use Ctrl+C to stop a foreground daemon.

## 6. Optional: connect an MCP-capable client

Use one local stdio registration in a compatible client (the exact settings
location depends on the client):

```json
{
  "mcpServers": {
    "orangemesh": {
      "command": "orangemesh",
      "args": ["mcp"]
    }
  }
}
```

The MCP process starts its own runtime, so stop a standalone local daemon
before starting it. `peer_query` is the peer-question tool; verify the client
handshake and tools on your own setup. See [client registration](docs/client-registration.md).

## Troubleshooting

- **No repository found:** On the answering machine, check `orangemesh repo list`,
  the description and allowed username. Restart the answering runtime. Ask a
  project-specific question; vague questions may not match.
- **Agent unavailable:** Check `orangemesh agent providers`, local provider login,
  executable access, and the answering machine's daemon diagnostics.
- **Connection fails:** Both devices need compatible transport modes, the same
  port, correct reachable private IPs, matching fingerprints, and permitted VPN
  routes/firewall rules. Start the listener first.
- **Address already in use or local IPC trouble:** Stop other OrangeMesh daemon,
  MCP, or one-shot processes on that machine before starting another.
- **Unknown or wrong answer:** Check the selected alias, branch, working-tree
  state, and cited files. The agent cannot reliably answer a decision that is not
  present in the checked-out repository.

Normal configuration lives at `~/.orangemesh/daemon.json` on macOS/Linux and
`%USERPROFILE%\.orangemesh\daemon.json` on Windows. `orangemesh messages`,
`logs`, `blocks`, `block`, and `unblock` are available for local diagnostics
and peer policy; run `orangemesh --help` for the complete command list. Review
logs and message content before sharing them.

## Development and further reading

Source lives under `src/network`, `src/mesh`, `src/runtime`, and `src/adapters`;
operational guides are in `docs/`. For a source checkout:

```sh
npm ci
npm run typecheck
npm run build
npm test
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for trust boundaries,
[ONBOARDING.md](ONBOARDING.md) for pairing details, and [SECURITY.md](SECURITY.md)
for deployment limitations. Licensed under [MIT](LICENSE).
