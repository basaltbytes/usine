---
"@usine/engine": minor
---

`StepOutputStore.prune(closedBefore)` deletes the body of each output whose item closed or merged before `closedBefore`, records `prunedAt` on its metadata, and returns how many bodies it deleted. `list` still returns a pruned output with its `prunedAt`, and `read` and `readCompressed` fail with `StepOutputPrunedError`. `memoryStepOutputLayer` takes an optional reader of item close times.
