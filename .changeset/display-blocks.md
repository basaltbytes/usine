---
"@usine/core": minor
"@usine/api": minor
---

`@usine/core/display` completes the display blocks that every client draws without knowing the kind. `OperationAction` is a button that calls a declared operation with its `operation`, `parameters` and `repository`, asks first when `confirm` is set, and carries the `can` of the member who read it; `Action` is either it or an `OpenAction`, so a notice's `actions` in the operator API can hold both. `Entry` is one line of what happened: a label, an optional summary and link, and the state `done` or `failed`. A `Secret` field input now carries `set`, whether a value is set, and never the value.
