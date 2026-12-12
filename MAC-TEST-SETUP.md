> This is a connectivity probe runbook, not the full OrangeMesh setup. For current installation, pairing, and repository registration, start with [README.md](README.md).

# OrangeMesh Mac-to-office-laptop test

This is a direct private-LAN test. Do not expose OrangeMesh through a public IP,
port forwarding, ngrok, Cloudflare Tunnel, or a wildcard firewall rule.

## Addresses

- Mac Wi-Fi address: `192.168.0.5`
- Office laptop Wi-Fi address: `192.168.0.8`
- Test TCP port: `43137`
- Mac VPN/tunnel address `100.90.207.76` is not used for this first test.

Both machines must be on the same reachable private network. On macOS, verify
the route with:

```sh
route -n get 192.168.0.8
```

## File to copy to the Mac

Copy this package to the Mac through an approved private channel:

`orangemesh-1.0.0-beta.1.tgz`

Do not copy `identity.json`, `daemon.json`, `tasks.db`, private keys, or the
office laptop's repository. The package contains the CLI and compiled runtime;
it has no runtime npm dependencies.

## Install on the Mac

Install Node 24.12 or later on the Node 24 line and OpenSSL 3. Check them:

```sh
node --version
openssl version
```

Then install the package locally for the current user:

```sh
mkdir -m 700 -p "$HOME/.orangemesh-mac-test"
cd "$HOME/.orangemesh-mac-test"
npm install --global /path/to/orangemesh-1.0.0-beta.1.tgz
orangemesh --help
orangemesh probe interfaces
```

Use the Wi-Fi address `192.168.0.5`. Do not select `127.0.0.1` or a public
address.

## Generate the Mac test certificate

Run this from `~/.orangemesh-mac-test`:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 1 \
  -subj "/CN=orangemesh-mac" \
  -addext "subjectAltName=IP:192.168.0.5" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "extendedKeyUsage=serverAuth,clientAuth" \
  -keyout mac.key -out mac.pem

openssl x509 -in mac.pem -noout -sha256 -fingerprint
openssl x509 -in mac.pem -noout -sha256 -fingerprint \
  | sed 's/^.*=//' | tr -d '\r\n' > mac.sha256
chmod 600 mac.key mac.sha256
```

Send only `mac.pem` and the contents of `mac.sha256` to the office laptop
operator through an approved channel. Never send `mac.key`.

## Receive the office certificate

After the office operator sends the office laptop's public certificate and
fingerprint, save them in this directory as:

- `office.pem`
- `office.sha256`

The fingerprint file must contain only the colon-delimited SHA-256 fingerprint.
Verify it independently:

```sh
openssl x509 -in office.pem -noout -sha256 -fingerprint
```

## Mac probe configuration

Create `mac-config.json`:

```json
{
  "localAddress": "192.168.0.5",
  "peerAddress": "192.168.0.8",
  "port": 43137,
  "allowedPeerAddresses": ["192.168.0.8"],
  "certFile": "mac.pem",
  "keyFile": "mac.key",
  "peerCertFile": "office.pem",
  "peerFingerprintFile": "office.sha256"
}
```

This is an exact one-address allowlist. The Mac will not accept another peer
address, a wildcard, or a public endpoint.

## Run the two-way test

On the office laptop, first allow inbound TCP `43137` only from `192.168.0.5`,
then start the listener:

```powershell
orangemesh probe listen C:\path\to\office-config.json
```

On the Mac, check the route and then run:

```sh
nc -vz 192.168.0.8 43137
orangemesh probe ping "$HOME/.orangemesh-mac-test/mac-config.json"
```

Keep the office listener running. In a second Mac terminal, start the Mac
listener:

```sh
orangemesh probe listen "$HOME/.orangemesh-mac-test/mac-config.json"
```

Then run the office laptop's `probe ping` using its own configuration. Both
listeners may remain active while testing both directions.

Expected result in each direction:

```text
Authenticated probe health response received
```

If the result is a timeout, check the route and host firewall. If it is a
certificate or fingerprint error, do not disable verification; re-check that
the public certificate and fingerprint belong to the intended machine.

## Failure checks

The test is not complete until these are confirmed:

1. A certificate with the wrong fingerprint is rejected.
2. A certificate with the wrong IP SAN is rejected.
3. A connection from an unapproved source address is rejected by the host
   firewall and by the application allowlist.
4. No public listener or port-forwarding rule exists.

The certificates above are one-day test certificates. Delete the test
directory and revoke any temporary firewall rule after testing.
