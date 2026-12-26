---
"@usine/agents": patch
---

A process that keeps an agent running on an SSH worker counts its 120-second lease only while it runs itself. After its container or machine was frozen for longer than that, the agent keeps running and the server connects to it again.
