---
"@usine/engine": patch
---

A data migration moves the GitHub poll cursors (`github-poll:<repository>`) and the webhook delivery cursor (`github-deliveries:<installation>`) to `plugin:github:poll:<repository>` and `plugin:github:deliveries:<installation>`, where the `github` plugin's cursors live, so no repository is polled from scratch after the upgrade.
