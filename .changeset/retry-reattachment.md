---
"@usine/api": minor
"@usine/config": minor
"@usine/core": minor
"@usine/engine": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

When GitHub, a worker, or its provider can't be reached while an attempt reattaches after a restart, usine tries again until it answers or a member cancels the run. The attempt keeps its worker slot, checkout, and conversation, and the run shows that it is reconnecting, with the last error (`RunView.reconnecting`). Before, the first temporary error ended the attempt. The new instance setting `settings.max_reattach_minutes`, unset by default, limits the time; when it passes, the attempt fails and the log names the limit and the last error. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. A provisioned machine from before the restart stays until usine has checked it for the attempt's checkout, also while the provider answers 404 for the machine but still lists it. In `@usine/executor`, `Executor` has the new method `maxReattachMinutes`, and `prepare` takes the retry of a reattachment as an optional second argument. `StepExecution` in `@usine/engine` has the new field `itemKey`. `MachineUnavailableError` has the new field `finding`, which tells a machine that is gone or a refused token from a failure that can pass, and `WorkerMachines.adopt` holds a machine without asking its provider.
