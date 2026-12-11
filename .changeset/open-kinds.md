---
"@usine/api": minor
"@usine/core": patch
"@usine/orchestrator": minor
"@usine/server": minor
---

Four kinds of the operator API can grow within a major version: needs, run states, changes, and harnesses. `@usine/api/open-union` exports `openUnion`, a tagged union whose last member matches any tag that its known members don't have. `NeedView`, a run's `RunStateView`, and the `ChangeTargetView` of a change notice are open unions, so a client decodes a member that it was built without to `{ _tag: "Unknown", tag, ...common }` (`{ kind: "Unknown", tag, id }` for a change) instead of failing the whole response: a need keeps `id`, `attention`, `projects`, `notice`, and the dismissal entries of its `can`; a run state keeps `label`; a change keeps `id`. An unknown member drops its other fields and encodes back to its wire tag, and every other union stays closed. `KnownNeedView` and `KnownRunStateView` are the closed unions that the server builds. A harness is already a kebab-case string.

A run's `state` in the operator API, and the `state` of a card's `loopStates`, is now an object, `{ _tag, label }`, instead of the tag alone: `label` is the state's sentence, from the new `run.state.*` entries of the core's catalog, with the state's data, such as "Handed off to shop/fix-ci" or "Canceled: a push replaced the head". `isStale` and `isStaleAfter` make every read stale except the `"never"` ones on a change of an unknown kind, as on a reset. `isOpenTag` of `@usine/core/run` accepts any string.

The web UI draws a need of an unknown kind under **Other** from its notice, with its buttons and its dismissal; shows an unknown run state's sentence, counts a run in an unknown state as open until it has closed, so its Board card keeps its run line, and offers only the actions of the run's `can` that it knows; and reads every view again on a change of an unknown kind. `usine status` reads a run's state as the tag of the object, or as the tag alone from an instance at an earlier version.
