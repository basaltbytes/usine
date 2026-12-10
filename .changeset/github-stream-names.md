---
"@usine/server": minor
---

The issue and pull request streams are named `github.issue` and `github.pr`. Loop files and stored loops that use `on: issue` or `on: pr` still load, and usine writes the new name the next time it saves the loop. A loop on a stream that isn't registered is quarantined with a problem at `trigger.on`, and a trigger key that its stream doesn't declare, such as `cron` on a `github.issue` loop, fails validation at that key.
