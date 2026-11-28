---
"@usine/executor": patch
---

The SSH, exe.dev, and Cloudflare executors prepare, release, and recover attempt checkouts through the checkout lifecycle that the local executor uses. SSH and exe.dev attempts behave as before. On a Cloudflare worker, a checkout kept while its parent task's stop was unconfirmed is checked for existence when a `cancel` confirms the stop, and its sandbox is destroyed if the checkout is gone or the sandbox no longer runs. A sandbox that a recovery can't destroy is logged, and the next start reconciles it. Cloudflare log and error messages use the same wording as the other worker kinds with the `cloudflare` label, such as "Preparing cloudflare Attempt workspace", and name the sandbox in the `host` field.
