---
"@usine/server": patch
---

`usine upgrade` commits `pnpm-workspace.yaml` with the pin when the install changed it, so the working tree stays clean with pnpm 12.
