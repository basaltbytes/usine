---
"@usine/plugin-github": minor
---

The `github` plugin reads `poll_interval` and `webhooks` from its entry under `plugins.github`, and its webhook secret from `plugins.github.secrets.webhook_secret`. In `endpoint` mode, it sets the App's webhook URL to `webhooks.public_url` when it starts, and reports `github.webhook_silent` when no verified delivery arrives in ten minutes. Its settings check refuses webhooks with a personal identity, which the core no longer checks, and `endpoint` mode unless `secrets.webhook_secret` names a variable that is set.
