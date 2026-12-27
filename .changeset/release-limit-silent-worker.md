---
"@usine/executor": patch
"@usine/server": patch
---

A worker that doesn't answer no longer keeps a stopping server waiting for up to 10 minutes per command. The release of a checkout that stays for its attempt's reattachment has 20 seconds for all its commands, and the next start cleans up what is left.
