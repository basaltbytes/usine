---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Every reason that a refused `can` entry gives now has an entry in the core's catalog in `@usine/api/messages`, and its `message` is the sentence that the entry renders from its `data`. `coreMessage(code, data)` builds such a `Message`. `access.denied` has one data shape for the API error and the `can` reason: `reason`, `permission`, `operation`, `scope` (`project`, `instance`, or `any`) and `project`, instead of the reason's `needs` and `project`; the operator policy names the project of a route that has one. `accessDenied(permission, scope, operation)` and `operationNotGranted(operation, permission)` of `@usine/orchestrator/operator` take the operation and the permission. `auth.member_required` names its `action`, and is the reason of an operation button for a credential without a member: "Sign in as a member to run this operation.", and `usine.worker_attempts_running` names what waits for the attempts.
