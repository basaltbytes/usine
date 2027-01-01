---
"@usine/core": minor
"@usine/agents": minor
"@usine/config": minor
"@usine/api": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

**Breaking**: agent files, their `decision` settings, and `settings.supervisor` in `usine.yaml` have `options` in place of `effort`. Write `options: { effort: high }` where you had `effort: high`. The first start moves each stored effort in one configuration revision, so an instance needs no edit. usine refuses a configuration folder, an edit as text, and a revert that still has `effort`, with a message that shows the new form: run `usine config export <folder>` again, or edit the files. `options` can have other options, as text, `true`, or `false`. No harness uses one yet, and usine logs the ignored ones when a session starts. Stored runs and attempts keep the effort that they ran with. In the operator API, the JSON of an agent and of the settings still has `effort`, so the web and desktop apps work as before.

In the packages, `BrainSpec`, `DecisionBrain`, and `AgentFile` have `options` in place of the `effort` field, `BrainView` is the schema of a brain with its effort for API views, and `@usine/config/brain-form` converts between the two forms.
