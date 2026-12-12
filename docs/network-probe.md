# Two-laptop endpoint probe

The probe exchanges one fixed JSON health response over mutual TLS. It uses explicitly configured private/local IPv4 addresses, a single peer, and manually exchanged certificates. It opens no repository and calls no model provider. Use Node 24.12+ on the Node 24 line and OpenSSL 3. Commands below use the installed `orangemesh` CLI. From a checkout, replace `orangemesh` with `npm run orangemesh --`. On Windows, use the `.cmd` commands if PowerShell blocks scripts.

## Routed private/VPN networks

Different private subnets are supported when an approved direct route exists.
After pairwise onboarding, `orangemesh route check` checks configured endpoint
IPs, IP SANs, the peer fingerprint and port, and the OS-selected route interface.
Confirm that interface with your network administrator or VPN policy. The check
is a snapshot; it does not guarantee TCP reachability, firewall access or
continuous route policy. Run the authenticated probe below to verify TCP and
mutual TLS. The diagnostic command below uses an independently initialized probe
config; do not run it on a port already held by the daemon.

## 1. Confirm the local network path

On both laptops, run `orangemesh probe interfaces`. Select a private, shared, link-local or loopback IPv4 address that the peer can route to. Confirm routed TCP reachability in both directions and use an inbound and outbound firewall policy for the chosen TCP port and exact peer addresses. The application rejects public addresses and does not bind to `0.0.0.0`; a host firewall is still recommended because the application cannot enforce all operating-system routing decisions.

For route diagnostics use `Find-NetRoute -RemoteIPAddress <peer-ip>` on Windows, `ip route get <peer-ip>` on Linux, or `route -n get <peer-ip>` on macOS. Check the resulting source address and interface. The probe binds the source or listener IP and checks that the configured local address is currently present on the machine.

## 2. Initialize the local config

Run `orangemesh init` on each laptop. Enter an agent name or press Enter to use the hostname. Enter this laptop's private/local IPv4 address, the other laptop's private/local IPv4 address, the comma-separated exact peer-IP allowlist, and the TCP port. Use the same port for both laptops. The peer address must be listed explicitly. `*`, `0.0.0.0/0`, public addresses and broad CIDRs are rejected. The name is a local setup label. Verified username-to-device binding is part of Phase 1.

The default configuration path is `~/.orangemesh/config.json`. Pass an explicit configuration path to `init`, `listen` and `ping` if needed. Initialization refuses to overwrite an existing file.

## 3. Create and exchange test certificates

Each laptop generates its own ephemeral leaf certificate. Change to the directory containing the config, with access limited to the current user. Replace `<local-ip>` with that laptop's configured private/local IP and give each laptop a distinct test name, such as `probe-a` and `probe-b`.

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 1 -subj "/CN=probe-a" -addext "subjectAltName=IP:<local-ip>" -addext "basicConstraints=critical,CA:FALSE" -addext "extendedKeyUsage=serverAuth,clientAuth" -keyout local.key -out local.pem
openssl x509 -in local.pem -noout -sha256 -fingerprint
```

Exchange the public certificate with the other operator through an approved corporate channel, save it as `peer.pem`, and independently verify its SHA-256 fingerprint with the operator. Save the colon-delimited fingerprint alone in `peer.sha256` beside the config. Keep the private key on the machine that generated it.

## 4. Run the probe

On both laptops, start the listener in one terminal and ping the remote listener from another terminal.

```sh
orangemesh probe listen
orangemesh probe ping
```

Record the result of each check in both directions.

1. Connected with valid certificates — expect an authenticated health response.
2. Wrong fingerprint or swapped peer certificate — expect failure. Restore the correct configuration afterwards.
3. Remove either configured local address while leaving another network active - expect both directions to fail. The listener closes once its configured address disappears. The client ends unanswered attempts after five seconds. Verify firewall logs show no probe traffic from an unapproved source address.
4. Reconnect or change networks - recheck routing and firewall policy before restarting the listener. If addresses change, update the configurations and reissue the affected IP SAN certificates. Confirm the old address is rejected and the updated pair succeeds.

## 5. Verify local CLI capabilities

CLI checks are independent of the probe. Begin with `codex --version`, `codex --help`, `codex exec --help`, `claude --version` and `claude --help`. Record the version and the available settings for structured output, approval behavior, tool restrictions, temporary sessions, and MCP or plugin configuration. Run inference only in an isolated synthetic fixture with an approved test account, model endpoint and egress policy.

For a first smoke test, ask for a constant response from a dedicated directory with no corporate content. Use a fresh profile with no third-party MCP servers, plugins or hooks. Candidate commands for the locally observed versions are below. Verify their applicability against installed help and the effective managed settings before running.

```sh
codex --ask-for-approval never exec --sandbox read-only --skip-git-repo-check --ephemeral --json "Return only the text AGENTMESH-PROBE."
claude -p --output-format json --permission-mode dontAsk --strict-mcp-config --tools "" -- "Return only the text AGENTMESH-PROBE."
```

Record structured output, exit behavior, authentication requirements and whether termination stops child processes. For the later adapter gate, verify explicit deny behavior with local fixture files and a controlled egress test endpoint. Treat observed CLI behavior as evidence for that version and profile. Production execution also requires the OS-enforced controls in [ARCHITECTURE.md](../ARCHITECTURE.md). [Codex headless documentation](https://developers.openai.com/codex/noninteractive) · [Claude Code headless documentation](https://code.claude.com/docs/en/headless)

Run `npm test` for local loopback and configuration checks. These checks verify TLS and input handling. The two-laptop trial supplies the route and disconnect evidence. The endpoint allowlist limits which IPs the application will use; mutual TLS and later device enrollment provide identity, and repository policy remains a separate authorization check.
