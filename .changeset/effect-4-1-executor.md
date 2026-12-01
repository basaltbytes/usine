---
"@usine/executor": minor
---

Requires `effect` 4.1.7 instead of 4.0.6 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The executor layers and `checkoutLifecycleFor` require `Digest` from `effect/crypto` instead of `Crypto`, and `readOutputs` takes the `Digest` service.
