# Phase 3 adapter boundary

The `ReadOnlyAdapter` interface is the only execution boundary. It receives the authenticated actor, an authorized repository alias/root, the task text, and an abort signal. It has no command runner, executable path, environment, credential, write API, or network client.

`DisabledAdapter` is the production default and returns `ADAPTER_DISABLED`. `SyntheticReadAdapter` is a deterministic local smoke-test adapter. `LocalProcessAdapter` accepts only a local absolute executable, fixed local arguments, a clean explicitly supplied environment, a bounded timeout/output, and task text over stdin; it never enables a shell or accepts an executable from a task. It requires `controlsVerified: true`, which is an explicit operator gate for independently verified filesystem, process-tree, and provider-egress controls.
