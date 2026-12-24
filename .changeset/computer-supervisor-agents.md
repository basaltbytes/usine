---
"@usine/agents": minor
---

The supervisor role accepts a third placement, `computer`, on the `host-login` route. There, Claude Code only reads and searches the session's directory, opens the resolved paths that usine checked, and attaches no file that a message mentions. Codex runs in its read-only sandbox without network access, from a home of its own that has a link to the member's `auth.json` and none of their rules, hooks, or MCP servers. It can read files outside the directory. A session is refused when Codex loads rules from the computer's system folder, because a rule can run a command outside the sandbox. A harness needs a minimum version there instead of the exact tested release.

`HarnessRuntime.inspect` reports a harness's version, kind of sign-in, and models without a model call, and `HarnessRuntime.computerEnvironment` prepares a harness's own folder on a computer. `runSupervisorTurn` fails with `SupervisorSessionMissing` when Claude Code or Codex no longer has the saved session. `SupervisorPlacement.run` returns a `SupervisorAnswer`, and `hostToolSet` serves a turn's toolkit over a connection.
