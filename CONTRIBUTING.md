# Contributing to OrangeMesh

OrangeMesh handles private device identities, peer authorization, repository
policy, and provider output. Changes in those areas need tests for both the
allowed path and the denied path.

## Local checks

Use Node 24.12.x through `<25`:

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack
```

Do not commit private keys, certificates, pairing invitations, daemon tokens,
provider credentials, repository contents, internal addresses, or tarballs.
Keep runtime dependencies at zero unless the design and security review
explicitly approve a change.

## Pull requests

Describe the trust boundary affected, the input validation added, the failure
codes or recovery behavior, and the tests run. Security-sensitive changes
should include a short threat-model note and avoid logging untrusted prompts,
credentials, paths, or provider output.
