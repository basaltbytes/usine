---
"@usine/server": minor
---

**Needs attention** shows every failure of GitHub polling, of schedules, and of a loop that can't evaluate an item under **Source failed**, with an icon and colour for the severity that its source reported, the title, a button for each fix that the source offers, such as **Labels** for a label usine couldn't create, and the whole sentence, rendered as Markdown, in **Details**. An entry that explains other failures, such as the GitHub token or a GitHub access problem, shows alone. Failures whose causes name each other all show. The entries replace **Poll failed**, **Label preflight failed**, and **Schedule failed**, and their IDs change, so an entry that you dismissed shows again once after the upgrade.
