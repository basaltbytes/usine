---
"@usine/api": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

On the page of a plugin, **External hosts** shows the host that a setting gives, such as `sentry.io`, instead of the setting's name, and **Origin** is **Declared** for a plugin that isn't bundled. `egress` in `GET /api/configuration/plugins` has the same hosts.
