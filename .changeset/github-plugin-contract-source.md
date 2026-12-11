---
"@usine/github": minor
"@usine/plugin": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

The `github` plugin's source uses only the plugin contract and the `github` host service: it reads its loops and repositories from its subscriptions, creates declared labels and keeps the label catalog in its cursor, and checks its settings, refusing webhooks with a personal identity at `webhooks.mode`. `@usine/github/items` and `@usine/github/failure` hold the item formats and failure helpers that the core and the plugin share, including `latestPollAt` and `failureGotToken`, the one rule for whether a failed request got the token, `RefreshHint.Item` names its stream, the supervisor starts a running plugin again when its settings change, and `@usine/orchestrator/label-reconciler` is removed.
