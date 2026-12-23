---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Members can archive supervisor conversations and filter their lists in the web UI and the desktop app. **Archive** in the menu of a conversation takes it out of that member's lists and marks it read. The conversation returns when someone posts a message or a later turn fails, or when the member selects **Unarchive**. A filter button lists only unread conversations, only archived ones, or those of the instance or one project. In the desktop app, you can bind keys to the commands `conversation.archive`, `conversation.unarchive`, `conversation.toggle-filter`, and `conversation.filter-project`. The API adds `POST` and `DELETE /api/conversations/:conversation/archive`, and `GET /api/conversations` returns `archived` for each conversation. In `@usine/orchestrator`, `ConversationStore` requires `archive` and `unarchive`, and `ConversationSummary` requires `archived`.
