---
"@usine/executor": patch
---

The local executor prepares, releases, and recovers attempt checkouts through the checkout lifecycle that the other worker kinds will share. A reattached local attempt fails its preparation, and its run retries on a new attempt, when its parent task was created for another checkout path, such as after the instance folder moved. The checks run before the attempt's credential is issued, and a new attempt's credential is issued once the repository's clone lock is held. Harvest and step-output commands run with the credential's environment. A failed step-output preparation reports the failing command. Log and error messages name the `local` worker kind, such as "Preparing local Attempt workspace", and a recovery that finds no checkout logs that nothing is left to reconcile.
