---
title: Connect an MCP client
description: Expose the usine operator API as MCP tools for Claude Code or Codex.
---

Connect a coding agent on your workstation (such as Claude Code or Codex) to an instance over MCP. Each permitted operator API operation appears as an MCP tool (such as `overview`, `detail`, and `approve`).

## Prerequisites

- An instance accessible over HTTPS (such as `https://usine.example.com`)
- A GitHub login enrolled as a member, with role bindings on the target projects
- `@usine/server` installed locally if using the stdio transport (`usine mcp`)

## Procedure

1. Create a [device token](/guides/create-a-device-token/) with `usine sign-in https://usine.example.com` or select **Create token** on the **Tokens** page in the sidebar footer. Store the token in a secret manager.
2. Open **Tokens**, select **Edit scopes** on the token, and restrict its access:
   - Keep only the project scopes the client needs (such as **Read** and **Operate** on one project).
   - Under **Operations**, list the comma-separated operation IDs the client may invoke (such as `operator.overview, operator.detail, operator.approve`; see the [Operator HTTP API](/reference/operator-api/) for all IDs).
   - Select **Save scopes**.
3. Register the MCP server in your client.

   Over HTTP for Claude Code:

   ```sh
   claude mcp add --transport http usine https://usine.example.com/api/mcp --header "Authorization: Bearer <token>"
   ```

   Over HTTP for Codex (in `~/.codex/config.toml`, with `USINE_TOKEN` set in your environment):

   ```toml
   [mcp_servers.usine]
   url = "https://usine.example.com/api/mcp"
   bearer_token_env_var = "USINE_TOKEN"
   ```

   Over stdio using `usine mcp`:

   ```sh
   claude mcp add usine --env USINE_TOKEN=<token> -- usine mcp --origin https://usine.example.com
   codex mcp add usine --env USINE_TOKEN=<token> -- usine mcp --origin https://usine.example.com
   ```

   Running `usine mcp` without `--origin` inside an instance folder connects to the local running instance using its local admin token.

## Check the result

Run `/mcp` in Claude Code or Codex and confirm that **usine** lists only the tools allowed by the token's scopes and operations. Ask the agent to read a project's overview to verify connectivity.

## Tool calls

- Each tool call runs against the operator API with the token's permissions and attributes actions (such as approvals) to the token's member.
- Tool inputs combine path parameters, query parameters, and an optional `body` field into one JSON object.
- Responses return JSON text, using pagination cursors (`nextOffset` or `next`) for lists, diffs, item bodies, transcripts (`runTranscript` and `runText`), and configuration text (`configurationEntityText` and `configurationRevisionChanges`). Responses larger than 24 KB (or errors larger than 10 KB) are truncated with guidance on reading the rest.
- `GET /api/changes` has no MCP tool. Neither do `GET /api/configuration/entities/:kind/:identifier` and `GET /api/configuration/revisions/:number`, which return whole texts for the configuration editors. A token that lists operations needs `operator.configurationEntityText` and `operator.configurationRevisionChanges` to read that text.
- The tool `callOperation` calls an operation of a loaded plugin, such as a repair that the plugin offers. It appears only when the token lists plugin operations: on **Tokens**, pick them under **Plugin operations**. A call of an operation that the token doesn't list gets `operation.not_listed`.
- MCP sessions expire after one hour of inactivity or when the token's allowed tool list changes; reconnect the client after editing token scopes.

Revoke the token under **Tokens** to end access immediately.
