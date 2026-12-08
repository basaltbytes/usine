---
"@usine/server": minor
"@usine/orchestrator": minor
"@usine/github": minor
---

Creating another GitHub App is a supported action. In setup mode, **GitHub App can't be installed on** and **GitHub rejected the credentials of App** have **Create another App**, which asks for a confirmation, moves `.usine/github-app.json` to `.usine/github-app.replaced-<UTC time>.json` with mode `0600`, removes `.usine/github-app-setup`, and returns to **Connect GitHub** with **Create a GitHub App** selected and the organization filled in. For a stopped instance, `usine replace-github-app` does the same; it refuses while `usine up` runs in the folder, without a credential file, and while `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set. The access problem text names the command instead of the guide's manual steps, in setup, **Needs attention**, conversations, attempt failures, and `usine status`. The new setup endpoint is `POST /api/setup/replace-app`. In `@usine/orchestrator`, the `NoApp` setup state adds `replaced`. In `@usine/github`, `local-secrets` adds `setAsideLocalSecrets`.
