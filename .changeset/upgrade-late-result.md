---
"@usine/server": patch
---

A server that a managed upgrade installed no longer logs an error when the upgrade helper records a good result and exits while the server checks on it. When the upgrade does end without a good result, the logged error names the status of the upgrade and says that the server starts no attempt while it waits.
