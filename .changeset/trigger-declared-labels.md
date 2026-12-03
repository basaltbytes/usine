---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

An issue or pull request trigger can declare the labels it starts on: `label` takes one label name or a list, of which the item must have at least one, and `without` takes a list of labels that the item must have none of. The trigger matches when both hold and its `if` condition is true, and `if` is optional when `label` is set. Labels compare without case sensitivity. A schedule trigger with `label` or `without`, a label in both lists, and a trigger with neither `label` nor `if` fail to load. Undeclared labels in either list warn like the labels in a condition. `IssueTrigger` and `PullRequestTrigger` in `@usine/config/trigger` have `label` and `without` fields and an optional `if`, and `triggerCondition` and `triggerLabelsHold` read them. `LoopFileView` returns `label` and `without`, and its `condition` is null for a trigger without `if`. The loop page shows both lists above the condition, and the loop form chooses them from the declared labels. Existing triggers work unchanged.
