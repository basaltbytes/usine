---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`GET /api/conversations/unread` returns the member’s unread count across readable scopes. `Conversations` and `ConversationStore` expose `unreadCount`. The web header reads this count without loading the inbox list. When you return to a tab or window, the header and open inbox refresh to show which conversations you’ve read.
