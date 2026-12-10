---
"@usine/server": minor
---

`usine up` runs GitHub polling and schedule ticks as the bundled `github` and `schedule` plugins. A plugin whose source fails is started again with a delay while the other plugins and the server keep running, and `usine up` stops at startup with the plugin's name when a plugin can't be loaded. A promise that the process rejects without a handler is logged instead of ending the server. The `/webhooks/github` endpoint asks the `github` plugin to re-read the repository a delivery names.
