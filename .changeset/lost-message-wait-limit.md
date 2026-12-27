---
"@usine/agents": minor
"@usine/server": minor
---

`settings.max_background_wait_minutes` also limits how long an idle Claude Code child waits for the turn of a message that it was sent, such as one that was lost while the orchestrator restarted. When the limit passes, the child fails with "The agent started no turn for a message within the wait limit", and usine salvages its uncommitted work. The time counts from when Claude Code reports that it is idle, or from the release of a held child, and starts again when a later message ends without a turn. It doesn't run while Claude Code works on another message. A Claude Code version that doesn't report when it is idle has no such limit. Without the setting, the child still waits until Claude Code reports the message or you send another one.
