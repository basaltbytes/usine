---
"@usine/server": patch
---

`usine up --detach`, `usine restart`, and `usine upgrade` no longer report that usine is running when another instance has the port. The command fails, and the output of the process that it started names the busy port and the process that has it.
