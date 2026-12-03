---
"@usine/gateway": minor
---

Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The layers that named temporary files with `Crypto`, such as `ChatGptLogins.layer` and `gatewayReloadLayer`, require `SecureRandom` from `effect/crypto`. The reverse proxy refuses a GitHub request whose method isn't a standard HTTP method, such as `PROPFIND`, with the new refusal reason `unsupported-method` and status 405, without calling the upstream. Like other refusals, it carries `x-usine-gateway-refusal` and is logged as `Gateway refused a request`. A provider slot still refuses such a method with `unsupported-path`.
