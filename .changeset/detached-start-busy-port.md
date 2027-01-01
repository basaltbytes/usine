---
"@usine/server": patch
---

`usine up --detach`, `usine restart`, and the restart at the end of `usine upgrade` in an instance folder that installs usine no longer report that usine is running when another instance has the port. The command fails, and the output of the process that it started names the busy port, and the process that has it if `lsof` finds one.

`usine up` exits with an error when it can't record in `.usine/instance.json` that it answers on its port.
