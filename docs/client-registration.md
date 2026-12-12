# Client registration

Every MCP-capable coding client uses the same single local stdio registration. The client does not receive a TCP port, peer certificate, repository path, or credential:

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

Use the equivalent `mcpServers`/stdio registration field for the supported client. The command must be the installed OrangeMesh binary, and the configuration path must be local to the user account. The server keeps JSON-RPC responses on stdout and diagnostics off stdout.

Task calls select a verified username and optional device ID. The client never supplies an executable, shell command, environment, repository filesystem path, certificate, or network destination. If a client cannot keep the stdio channel private or does not support bounded tool errors, do not register it.

Interoperability is limited to the MCP protocol surface; each client still needs a local smoke test for initialize, tools/list, discover_agent, ask_agent, get_task_status, get_task_result, and cancel_task.

The MCP process starts its own local runtime. Stop any standalone OrangeMesh daemon or one-shot query on the same machine before connecting. Complete pairing, repository registration, and provider setup first; see the [README](../README.md). Use `peer_query` for repository-routed provider questions.
