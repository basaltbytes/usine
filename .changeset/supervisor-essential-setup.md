---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

With `settings.web_pages: essential`, the web UI shows the supervisor inbox, the **Conversations** entry and page, and `?conversation=` while `GET /api/conversations/status` returns `ready`, and switches without a reload when a `configuration` change notice follows a status change. While the supervisor isn't ready, it hides them with the existing conversations, requests no conversations, and `/conversations` shows **Page not shown** with the status's reason and says that an instance admin sets up the supervisor at `/setup`. Under `essential`, a permission request offers **Allow once** and **Deny** only, since the page that revokes standing grants is hidden. Setup has an optional **Supervisor** section after **Provider connections** that saves `settings.supervisor` as a configuration revision before **Open usine**, starting from the first agent's brain that the supervisor can use; at `/setup` after setup, it shows the supervisor's status with the reason and changes the supervisor. `GET /api/configuration/capabilities` returns `supervisorHarnesses`, the harnesses that saving `settings.supervisor` admits, which `@usine/config/instance` exports as `supervisorHarnesses()`, and the supervisor choices in setup and **Settings** list only those harnesses, by label.
