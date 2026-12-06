---
"@usine/server": minor
---

With `settings.output_retention_days`, usine deletes the content of the step outputs of issues and pull requests that closed or merged more than that many days ago, and keeps their metadata. Without it, nothing is deleted. The task page shows such a walkthrough as removed, with the time, in **Walkthrough**, and such an output as **Removed** under **Outputs**. `GET /api/runs/:runId/outputs/:name` answers `410` with `StepOutputPrunedError`. **Instance > Settings** shows and edits the setting.
