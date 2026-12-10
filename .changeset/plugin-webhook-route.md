---
"@usine/server": minor
---

Each plugin that declares a webhook receives its deliveries at `POST /webhooks/<plugin name>`, verified with the scheme and secret it declares. `/webhooks/github` is this route for the `github` plugin, with the same statuses and limits as before, and answers 404 when the instance has no GitHub App. A source failure's repair that names an operation shows no button in the web UI yet.
