---
"@usine/gateway": minor
---

Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The layers that named temporary files with `Crypto`, such as `ChatGptLogins.layer` and `gatewayReloadLayer`, require `SecureRandom` from `effect/crypto`. The reverse proxy answers a request whose method isn't a standard HTTP method with 405, without calling the upstream, and logs `Proxy refused a request with an unsupported method`.
