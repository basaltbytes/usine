---
"@usine/core": minor
"@usine/config": minor
"@usine/engine": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A pull request loop can set `check`, the name of a GitHub check run, such as `usine/walkthrough`, that usine posts on the head of the pull request that started each run: in progress once an attempt starts, success when the head has a stored output of the loop from this run or an earlier one, failure when the run closes without one, and cancelled when you cancel it. Each run has one check run, whose **Details** link opens the pull request's task page, and the loop form and the Flow drawer edit the name. The GitHub App now requests **Checks: read and write**, which an installation may withhold: runs then succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. CI waits leave out the check runs that the App posts, so they never hold or fail a wait. `@usine/core` adds `@usine/core/check-run`. In `@usine/engine`, `Submission` and `RunSnapshot` add `check`, `usine_trigger_events` adds the nullable `check_name` column, and `@usine/engine/run-checks` stores each run's check run in `usine_run_check_runs`. `@usine/github` adds `GitHubCheckWriter` at `@usine/github/check-writer`, `Installation` adds `checks`, and `tokenPermissions` takes the installation's grants. `@usine/orchestrator` adds `RunChecks` and `InstanceOrigin` at `@usine/orchestrator/run-checks`.
