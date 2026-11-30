---
"@usine/executor": patch
"@usine/server": patch
---

An attempt's checkout has remote-tracking branches, as a regular clone does. The executor gives each repository's cached clone the standard fetch refspec, `+refs/heads/*:refs/remotes/origin/*`, when it creates the clone and each time it prepares a checkout from an existing one. In a checkout, `git fetch origin <branch>` now updates `origin/<branch>`, so commands such as `git rev-parse origin/main`, `git diff origin/main...HEAD`, and `git branch --set-upstream-to=origin/<branch>` succeed. Checkouts that share a cached clone share these refs; each checkout's base commit stays in its private ref.
