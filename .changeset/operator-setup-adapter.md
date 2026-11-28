---
"@usine/orchestrator": minor
---

`Operator.setup(errorTag)` from `@usine/orchestrator/operator` provides the Operator while the GitHub App credentials are absent. It answers the reads and the attention dismissals, and returns the needs-setup overview with `errorTag`. Its other members fail with `BackendUnavailableError`, which `@usine/orchestrator/operator` now exports and which is part of `OperatorError`. `Operator.overview` returns `FactoryOverview`, either the ready or the needs-setup overview. Attention dismissals in setup mode require the `admin` permission, as they do in a running factory.
