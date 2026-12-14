---
"@usine/api": minor
"@usine/core": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

The supervisor checks the item and destination before asking a member to allow a board move. Both move endpoints accept a writable lane ID or a unique lane name. Lane errors list the writable IDs or explain how to configure a writable lane. When an approved call fails, the conversation shows the API error message.
