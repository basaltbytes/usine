---
"@usine/executor": patch
"@usine/server": patch
---

An attempt's checkout has remote-tracking branches, as a regular clone does. The executor gives each repository's cached clone the standard fetch refspec, `+refs/heads/*:refs/remotes/origin/*`, when it creates the clone and each time it prepares a checkout from an existing one. In a checkout, `git fetch origin <branch>` now updates `origin/<branch>`, so commands such as `git rev-parse origin/main`, `git diff origin/main...HEAD`, and `git branch --set-upstream-to=origin/<branch>` succeed. Checkouts that share a cached clone share these refs, so when two checkouts fetch the same moved branch at the same time, one fetch can fail with `cannot lock ref`, and running it again succeeds. Preparing a checkout doesn't update these refs, and each checkout's base commit stays in its private ref.
