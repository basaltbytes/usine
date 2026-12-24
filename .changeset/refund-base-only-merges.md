---
"@usine/core": minor
"@usine/engine": minor
"@usine/server": minor
---

A run that only merges the base branch into its pull request no longer uses up the cycle budget. On a loop with a `ci` policy, usine refunds the cycle when every commit that the run adds is a merge of the base branch, including a merge with conflict resolutions. The limit of three refunds per item and loop between budget resets still applies.
