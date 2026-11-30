---
"@usine/github": minor
"@usine/server": patch
---

The GitHub App's **Workflows: read and write** permission is optional. An installation that withholds it no longer fails discovery, so polling, label updates, and webhook delivery polling run as usual, and attempt tokens with `permissions: write` omit `workflows`. GitHub then refuses any agent push that adds or changes a file under `.github/workflows/`. An installation that grants it gets the same tokens as before. Each attempt token reads the installation's current permissions, so granting or removing Workflows later applies to the next attempt without a restart. In `@usine/github/github-app`, `REQUIRED_REPOSITORY_PERMISSIONS` no longer lists `workflows`, `APP_REPOSITORY_PERMISSIONS` lists every permission the App requests, and `Installation.workflows` records whether the installation grants it.
