---
"@usine/server": minor
---

The task page's **Walkthrough** tab saves the sections and files that a member marks reviewed, so the marks survive a reload and no other member sees them. `GET` and `PUT /api/runs/:runId/outputs/:name/review` read and replace the calling member's marks on a step output; a save whose stamp isn't the walkthrough's commit returns `409` with `WalkthroughStampMismatchError`.
