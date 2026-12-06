---
"@usine/orchestrator": minor
---

`WalkthroughReviewStore` in `@usine/orchestrator/walkthrough-review` stores each member's review marks on each step output, with a memory adapter and a `SqlClient` adapter. `OperatorObservation.walkthroughReview` and `saveWalkthroughReview` read and replace the calling member's marks, and `OperatorObservation.layer` now requires the store. The operator API's `walkthrough` group serves them.
