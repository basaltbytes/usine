---
"@usine/orchestrator": patch
"@usine/server": patch
---

A supervisor turn that stops on an unexpected error shows **Failed** with "The supervisor stopped on an unexpected error. The orchestrator log has the cause.", and the conversation runs its next queued message. Such a turn used to show **Running** until the orchestrator restarted. The orchestrator logs the error line `Supervisor turn died`, whose `defect` and `message` fields name the error, and the `Conversation worker stopped` line has `error` and `message` fields and the full cause as text.
