---
"@usine/server": patch
"@usine/executor": patch
---

`usine computer` reads the `PATH` of the login shell again for each check of Claude Code and Codex, and runs the next turns with it. After **Check again**, an agent that you installed or moved while the computer was connected runs conversations without a restart. While the instance can't be reached, a retry sends the last report instead of starting both agents again: the computer checks them at most once every 10 minutes, and again as soon as it's connected.
