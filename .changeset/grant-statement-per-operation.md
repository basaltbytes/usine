---
"@usine/core": minor
"@usine/orchestrator": minor
---

Each operation that needs more than `read` now states in its declaration whether a standing grant can cover its calls, so an operation without that statement doesn't type-check. `isGrantable` moves from `@usine/core/permission-request` to `@usine/orchestrator/operator/http` and allows a grant only for an operation whose declaration states it grantable. `covers` no longer checks whether the operation is grantable: call `isGrantable` first.
