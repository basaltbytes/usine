---
"@usine/server": minor
"@usine/orchestrator": minor
---

With a personal identity, when usine can't use your GitHub token while it runs, for example after `gh auth logout`, **Needs attention** shows one **GitHub token unavailable** entry with the reason, the fix, and since when, instead of a **Poll failed** entry for each repository. A project member who doesn't see the entry still sees the **Poll failed** entries of their repositories. A loop with `check` gets a **Check run not posted** entry that says GitHub lets only GitHub Apps create check runs. **Instance > Members** reads `GET /api/github` and, with a personal identity, has no **Add member** form and says why. A dismissed **GitHub access** entry now stays dismissed while later checks find a problem with the same kind, App, accounts, repositories, and permissions, even when GitHub's message, a time, or a settings link changes. In `@usine/orchestrator`, `NeedView` adds `GitHubTokenNeed`, `CheckRunsWithheldNeed` adds `reason` (`withheld` or `personal-identity`) and `login`, and `PollCycle` adds `tokenUnavailable`.
