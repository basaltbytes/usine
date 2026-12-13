---
"@usine/core": minor
"@usine/cloudflare": patch
"@usine/executor": patch
---

Add `credentialRequest` to `@usine/core/credential/request`. The Cloudflare sandbox and the supervisor's host route use it to attach provider credentials only to the configured origin and disable automatic redirects.
