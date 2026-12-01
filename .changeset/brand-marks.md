---
"@usine/core": minor
"@usine/agents": minor
"@usine/gateway": minor
"@usine/orchestrator": patch
"@usine/server": minor
---

The web UI shows each harness's mark, in its vendor's colours, before its label: in the agents list and agent page, the harness choices of the agent form and **Settings**, the worker preflight rows, a run's attempt details, the loop page, the **Settings** supervisor value, and the statistics. **Provider connections** shows each provider's mark before its name. Tooltips, Needs attention titles, retry descriptions, the transcript's start notice, and the model chart name a harness by its label instead of its ID. `@usine/core/agent/mark` adds `BrandMark`, a mark's drawings for light and dark backgrounds; `ModelProvider` has an optional `mark`, harness descriptors and `HarnessPresentation` have a nullable `mark`, `GET /api/configuration/capabilities` returns it in `harnessDetails`, and provider connection reports return each provider's `mark`. The orchestrator fills in the mark of a provider that a gateway from before marks reports without one.
