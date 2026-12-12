# Phase 1 daemon, identity, and discovery

Phase 1 adds a dependency-free local daemon, stable Ed25519 device identities, issuer-signed enrollment, signed endpoint records, bounded directory synchronization, and mTLS peer RPC.

The endpoint allowlist remains a reachability filter. It does not identify a user or grant repository access. A peer must have both an explicitly configured private/local IP and a trusted device enrollment.

## Bootstrap

Generate a device identity:

```sh
orangemesh identity generate alice ~/.orangemesh/identity.json
```

An operator holding the enrollment issuer key can create a signed enrollment:

```sh
orangemesh identity enroll ~/.orangemesh/identity.json issuer-key.pem ~/.orangemesh/alice.enrollment.json
```

Create a daemon configuration beside the existing Phase 0 transport configuration:

```json
{
  "transportConfig": "../config.json",
  "transportMode": "https",
  "identityFile": "identity.json",
  "issuerPublicKeyFile": "issuer-public.pem",
  "enrollmentFiles": ["alice.enrollment.json"]
}
```

For a Windows laptop without firewall-administration rights, use a persistent
outbound session instead of an inbound listener. The Mac (or another machine
with an approved inbound rule) uses `"transportMode": "session-listener"` and
the Windows laptop uses `"transportMode": "outbound"`. The Windows process
dials the Mac once over the exact private address and both peers exchange
authenticated RPC messages over that full-duplex TLS session. No public
endpoint, wildcard, proxy, relay, or firewall bypass is introduced.

Start the foreground daemon with:

```sh
orangemesh daemon ~/.orangemesh/daemon.json
```

The daemon validates every enrollment before starting. Its local IPC uses a per-user token file and a Unix socket or Windows named pipe. Peer RPC is mutual TLS over the exact Phase 0 endpoint and currently exposes bounded `directory.sync`.

Discovery is manual/seeded and authenticated. OrangeMesh does not publish a public registry, accept wildcard endpoints, or infer identity from an IP address.
