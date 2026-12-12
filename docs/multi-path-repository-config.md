# Multi-path project configuration

A project alias can contain one or more independently configured directories.
Names, paths and authorized usernames below are illustrative; choose local values.

```json
{
  "repositories": [
    {
      "alias": "sample-project",
      "displayName": "Sample Project",
      "description": "Two related components",
      "paths": [
        { "name": "component-one", "path": "/work/component-one", "description": "First component" },
        { "name": "component-two", "path": "/work/component-two", "description": "Second component" }
      ],
      "allowedUsernames": ["peer-user"],
      "access": "read-only"
    }
  ]
}
```

Paths must resolve to existing directories. They may be absolute or relative to
`daemon.json`. Duplicate or overlapping roots, filesystem root, and the user's
home directory are rejected. Each is resolved with `realpath`; file lookups
through the repository policy reject symlink escapes. No common parent directory
is inferred. Peer requests name only the alias; model output cannot select paths.

Use `orangemesh repo add` for interactive setup, or pass repeated `--path` and
matching `--path-name` flags, plus `--name`, `--display-name`, `--description`
and `--allow`. `repo list` displays local configuration; `repo remove <alias>`
only removes the entry. Changes take effect after a daemon or MCP restart.
Legacy `root` rules are converted in memory and written as `paths` on the next
successful add or remove, retaining their allowed usernames. Back up the config
before editing.

The provider router selects a permitted project and queries each approved path
separately, returning answers labelled by logical path name. Multi-path results
include each path's branch and worktree state; single-path results retain
`context.branch` and `context.status`. Delegated task adapters are also invoked
per path. This does not synthesize a single cross-repository reasoning pass; the combined
answer is returned after all paths finish, rather than streamed.

**Security boundary:** authorization and path validation do not sandbox a model
provider. A provider may be able to read other files, use tools or send data
outside these directories unless separately enforced OS-level filesystem,
process, and egress controls prevent it. Output filtering removes some common
secrets and paths but cannot guarantee removal of all sensitive data; review and
verify controls before enabling peer access. Peer response metadata omits local
absolute paths and requester identity, but model-generated answers can still
contain sensitive content. See [SECURITY.md](../SECURITY.md).
