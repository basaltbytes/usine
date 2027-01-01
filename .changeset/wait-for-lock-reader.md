---
"@usine/server": patch
---

`usine up` no longer stops with "another usine process is running" when another command, such as `usine status`, reads the instance lock at the same moment. It waits up to one second for the lock before it refuses to start.
