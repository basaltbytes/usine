---
"@usine/executor": minor
"@usine/orchestrator": patch
"@usine/server": patch
---

When GitHub or a worker can't be reached while an attempt reattaches after a restart, usine tries again for up to 15 minutes, and the attempt keeps its worker slot, checkout, and conversation. Before, the first temporary error ended the attempt. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. `@usine/executor` exports `retryReattachment` and `reattachmentDeadline`, and `CheckoutRequest` has the optional `reattachDeadline`.
