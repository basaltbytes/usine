---
"@usine/core": minor
"@usine/gateway": minor
"@usine/agents": minor
"@usine/executor": patch
---

The gateway accepts Pi's `POST /openai-responses/v1/codex/responses` with a ChatGPT login and refuses it with an API key. The provider catalog defines this path as a subscription alias for `/v1/responses`. Pi's gateway subscription recipe configures Pi to send a placeholder JWT and read the caller token from `USINE_GATEWAY_TOKEN`. In-process Pi sessions use the host login and record the billing pool that Pi reports.
