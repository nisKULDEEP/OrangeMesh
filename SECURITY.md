# Security policy

## Supported deployment

OrangeMesh `1.0.0-beta.1` is intended for controlled private-LAN or approved
corporate-VPN pilots. It is not designed to be exposed to the public internet.
Do not configure public endpoints, wildcard listeners, broad CIDRs, relays,
proxies, or unauthenticated discovery.

## Reporting a vulnerability

Please do not disclose security vulnerabilities in a public issue. Until a
repository security-advisory address is configured, contact the project
maintainer privately through the organization's approved security channel and
include the affected version, operating system, minimal reproduction, impact,
and required access. Remove credentials, private keys, prompts, repository
contents, and internal addresses from logs.

Do not send private keys, pairing invitations, daemon tokens, provider tokens,
or unredacted repository data in a report.

## Security boundaries

OrangeMesh authenticates paired devices and enforces local policy; it does not
replace corporate identity, endpoint protection, VPN controls, OS sandboxing,
provider policy, or repository authorization. A local provider may still send
approved repository data to its configured model service. Review provider
egress and effective filesystem/process controls before enabling real work.

## Operational checklist

- Verify package and certificate SHA-256 digests out of band.
- Keep private keys and daemon tokens readable only by the owning user.
- Use exact peer addresses and a private network profile.
- Configure repository aliases explicitly and default to no repositories.
- Keep adapters disabled until OS process/filesystem/egress controls are
  independently verified.
- Redact logs before sharing diagnostics.
