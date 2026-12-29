---
"@usine/agents": patch
"@usine/executor": patch
"@usine/server": patch
---

A supervisor turn that runs on Pi stops as soon as its session files pass `supervisor_limits.conversation_size_mib`, instead of filling the orchestrator's disk until the turn ends. In `@usine/agents/pi`, `piRuntime` and `piChildLayer` now also require `FileSystem`.
