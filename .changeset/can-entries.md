---
"@usine/api": minor
"@usine/core": minor
"@usine/engine": patch
"@usine/orchestrator": minor
"@usine/server": minor
---

Each object that the operator API returns says what the caller may do with it now, in `can`: one entry per operation, allowed, or refused with a `Message` (a code, its data, and a sentence) that says why. A refused permission comes before a refused state. Runs replace `canApprove`, `canRetry`, `canResolveFailure`, `canApplyCiLabels`, `canCancel`, and `canRunAgain` with `can` entries for every run operation, and add `failureUnresolved`. Board cards carry `move`, stalled items the action that unblocks them, needs their dismissal and the operations of their buttons, loops `pause` and `unpause`, workers `runPreflight`, projects the configuration entities the member may create there and whether they may talk to the supervisor, and `GET /api/auth/session` the instance's `can` and the `grantable` grants of a token. `mergeCheck` answers `{ pullRequest, head, method, can: { merge } }`: it refuses a member without maintain with `access.denied` before it reads GitHub, and otherwise with one `merge.*` code per refusal or `merge.no_method`; `mergePullRequest` refuses with `MergeRefused` and the same code. A member's change stream sends a reset when their permissions change. `@usine/core` adds `@usine/core/message`, `@usine/core/can`, and `@usine/core/display` (`Notice`, `OpenAction`, `Field`), and `RunState.operatorActions` names its keys by operation. `boardTaskRuns` moves to `@usine/api/board`.
