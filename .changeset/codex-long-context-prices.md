---
"@usine/core": minor
"@usine/agents": minor
"@usine/orchestrator": patch
---

Codex usage prices a model request with more than 272K input tokens, cache reads and writes included, at OpenAI's long-context rates: twice the input and cache rates and 1.5 times the output rate. `SessionTokensUpdated` has a `longContext` breakdown for the tokens of those requests, which Codex sessions and completions report and which an orchestrator restart restores. `HarnessDescriptor.price` and `openAiPrice` take that breakdown, and a model's rates can have `longContext` rates. `CodexTokenUsage` selects the latest request's usage as `last`, and `codexTokenMeter` tallies it. The `UnknownModelError` message for a model that Codex lacks lists only the models that Codex shows, and the `Codex rejected an unknown model` log entry lists the hidden ones under `hidden`.
