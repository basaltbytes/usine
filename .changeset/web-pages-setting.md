---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Add the `settings.web_pages` instance setting. With `essential`, the web UI shows every member only Overview without statistics, each project's board and Tasks list, task pages, and run pages; configuration, members, tokens, the supervisor inbox, and statistics are hidden, and their URLs show **Page not shown**. The overview and the Settings view of the operator API carry the value as `webPages`. The operator API and its permission checks are the same with either value.
