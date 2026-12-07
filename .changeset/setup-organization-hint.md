---
"@usine/orchestrator": minor
"@usine/server": minor
---

Before the GitHub App exists, setup looks up the owner of each registry repository on GitHub. When one organization owns them, setup fills in **Organization** in the App form and says that an owner of the organization, or a GitHub App manager in it, can create the App there, and that only an owner can install it. For a personal account, the field stays blank and the hint says to sign in to GitHub as that user; for an owner that GitHub doesn't have, such as `YOUR_ORG`, the hint asks to correct the registry and links to the new [Fix GitHub access](https://docs.usine.dev/guides/fix-github-access/) guide; for repositories on several accounts, setup warns that one installation covers one account. The `NoApp` and `MissingKey` setup states of `@usine/orchestrator` add `owners` and `repositories`.
