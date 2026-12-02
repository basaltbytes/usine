---
"@usine/agents": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

On an instance with a local worker, the supervisor runs on the orchestrator host, as local attempts run: with the harness's own binary and login, such as the one that `claude auth login` sets, the local worker's login lock, and no container runtime or usine sign-in. Its status is `ready` when the harness passes the preflight that local attempts run, and otherwise names the preflight's reason. A turn that an instance admin posts has the harness's tools as a local attempt has them; other members' turns keep reading tools only, with Codex under its `read-only` sandbox policy. An instance without a local worker keeps the read-only supervisor sandbox. Startup logs `Chose where the supervisor runs` with the placement and the reason, `GET /api/conversations/status` returns `placement` and the caller's `tools`, and setup, **Configuration > Settings**, and the new conversation pane describe the supervisor by its placement. A conversation whose earlier turns ran in the supervisor sandbox starts a new harness session on the host; its messages and events stay. For integrators, `SupervisorSandbox` is now `SupervisorPlacement`, `SandboxRequest` is `SeatRequest`, and `missingCredential` is `brainUnavailable`.
