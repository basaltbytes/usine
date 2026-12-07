---
"@usine/orchestrator": patch
"@usine/server": patch
---

A blank `USINE_GITHUB_TOKEN`, in the environment or the instance `.env` file, is refused with `USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.` instead of falling back to the gh login; other blank variables still read as unset. In setup mode, operator actions fail with `GitHub isn't connected. Finish setup to use operator actions.`, which no longer names the GitHub App.
