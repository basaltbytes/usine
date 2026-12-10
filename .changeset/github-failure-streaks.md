---
"@usine/github": minor
---

New `@usine/github/failure-streaks` subpath: the streak rule that decides when a repository's failed GitHub reads are reported. `advance` counts each repository's observations in a row with a GitHub failure and reports them from the third, reports any other failure at once, and keeps a streak through a rate-limited or skipped observation. It is generic over the failure type, so the GitHub plugin's polls and the core's CI reconciles each keep their own streaks.
