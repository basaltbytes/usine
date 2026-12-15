---
"@usine/api": minor
"@usine/server": minor
---

The desktop app, `usine sign-in`, and `usine provider` can connect to different releases with the same 0.x API contract, including different `next` builds. `GET /api/versions` returns a `contract` fingerprint that clients send in `X-Usine-Api-Version`. Incompatible requests receive HTTP 426 `api.version_mismatch`. The desktop app indicates whether to update the app or upgrade the instance. The bundled web UI still checks the exact release and prompts you to reload after an upgrade. Lifecycle commands and `usine mcp` omit the header so they can work across upgrades.
