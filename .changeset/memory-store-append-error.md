---
"@usine/orchestrator": patch
---

`memoryConversationStoreLayer` fails with `ConversationStoreError` when `append` gets a turn of a conversation that it doesn't store, as the SQLite store does, instead of dying.
