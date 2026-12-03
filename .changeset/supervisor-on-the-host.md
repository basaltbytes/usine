---
"@usine/agents": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

On an instance with a local worker, the supervisor runs on the orchestrator host, as local attempts run: with the harness's own binary, login, and tools, such as the login that `claude auth login` sets, the local worker's login lock, and no container runtime or usine sign-in. Only instance admins can ask it there: for any other member, starting a conversation or posting returns `409` with `SupervisorNotReady` and the reason "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.", and the inbox shows that reason in place of the message box. Its status is `ready` when the harness passes the preflight that local attempts run, and otherwise names the preflight's reason. An instance without a local worker keeps the read-only supervisor sandbox, and every member who can post asks it as before. Startup logs `Chose where the supervisor runs` with the placement and the reason, `GET /api/conversations/status` returns `placement`, `tools`, and the caller's `refusal`, and setup, **Configuration > Settings**, and the new conversation pane describe the supervisor by its placement. A conversation whose earlier turns ran in the supervisor sandbox starts a new harness session on the host; its messages and events stay. For integrators, `SupervisorSandbox` is now `SupervisorPlacement`, `SandboxRequest` is `SeatRequest`, and `missingCredential` is `brainUnavailable`.
