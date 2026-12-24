---
"@usine/agents": minor
"@usine/core": minor
"@usine/executor": minor
---

Worker preflight returns the models that Claude Code, Codex, and OpenCode offer. `HarnessReady.models` has a `HarnessModels` from `@usine/core/agent/capability`: the harness, the model's provider, and every model name that a launch accepts, such as `opus` and the model that it stands for. Claude Code and Codex list the models on every credential route, with the credential that an attempt would use; behind a gateway, preflight uses a short-lived anonymous attachment. If a harness can't list its models for a reason other than a failed login, preflight passes without a list and logs the reason at Info. `PreflightReport.models` has the lists of a worker. Worker preflight no longer refuses an OpenCode model that OpenCode doesn't list when it lists other models of the provider; launch still refuses it. A `ProbeTarget` can set `modelHost`, the host that lists the models, and `unlistedModel`.
