---
"@usine/plugin-github": minor
---

The `github` plugin reads `poll_interval` and `webhooks` from its entry under `plugins.github`, and its webhook secret from `plugins.github.secrets.webhook_secret`. In `endpoint` mode, it sets the App's webhook URL to `webhooks.public_url` when it starts, and reports `github.webhook_silent` when no verified delivery arrives in ten minutes, with one log line for the silence. Outside `endpoint` mode, the server answers `POST /webhooks/github` with 404 before it reads the secret or the body. Its settings check refuses webhooks with a personal identity, which the core no longer checks, and `endpoint` mode unless `secrets.webhook_secret` names a variable that is set. The check runs at each start too, so an `endpoint` entry whose variable is unset at a start keeps the plugin stopped, with no polling, until the variable is set and the instance restarts.
