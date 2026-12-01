---
"@usine/agents": minor
"@usine/executor": minor
"@usine/gateway": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The supervisor runs on an instance without a worker gateway. Its model requests then go through the orchestrator host, which adds the credential of the host's Claude Code or Codex login that local attempts and `usine login` already use, so the quickstart needs no other sign-in; no credential enters the supervisor's container. Without a host credential for the provider of the supervisor's harness, the supervisor's status is `setup-required` with the provider and the fix. The startup check now sends a request through the model relay from inside its container, so a host whose container can't reach the relay, such as macOS with Docker Desktop, reports the cause instead of `ready`. Pi opens its seat on `host-login`. A `configuration` change notice tells readers to read the status again when the startup check ends and after a local provider connection changes. `@usine/executor/supervisor` exports `ModelRoute`, `ModelRouteError`, `SupervisorRoute`, and `hostModelRoute`, and `GatewayModelError` is now `ModelRouteError`; `@usine/agents/harness` exports the host login locations and `hostCredential`; `@usine/gateway/llm` exports the gateway's request rules and `refreshChatGptTokens`.
