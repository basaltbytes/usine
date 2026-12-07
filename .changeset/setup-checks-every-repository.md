---
"@usine/orchestrator": minor
"@usine/server": minor
---

Setup's **Check installation** checks the GitHub App, its installation, and each repository in the registry, and lists each problem with its cause, its fix, and a link to the GitHub page where you make the fix: the same text as **GitHub access** in **Needs attention**. For an App that the personal account `andril-huco` owns and a registry repository of the organization `Humans-Connexion`, setup stops on **GitHub App can't be installed on Humans-Connexion** with the transfer instruction and **Open advanced settings**, instead of continuing to sign-in. Setup also stops on a problem that affects every repository, such as rejected App credentials, which used to fail the check with HTTP 502. Other problems, such as a repository that the installation doesn't include, appear under **GitHub App access**, and **Open usine** stays available. In `@usine/orchestrator`, the `NeedsInstallation` setup state replaces `url` and `message` with `problems`, and `Repositories` and `Ready` add `problems`.
