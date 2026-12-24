---
"@usine/server": patch
---

Archive requests for conversations reach the server one at a time, in the order you made them, in the web UI and the desktop app. If you archive a conversation and unarchive it before the server answers, it ends in your list. In the web UI, a list refresh during a request no longer brings an archived row back for a moment.
