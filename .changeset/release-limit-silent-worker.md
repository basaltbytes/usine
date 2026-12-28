---
"@usine/executor": patch
"@usine/server": patch
---

When a server stops, the release of a checkout that stays for its attempt's reattachment has 20 seconds for all its worker commands, instead of up to 10 minutes for each command on a worker that doesn't answer. The next start cleans up what is left. The rollback of a new preparation, and requests to a gateway or to Cloudflare, keep their own limits.
