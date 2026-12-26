---
"@usine/agents": minor
"@usine/api": minor
"@usine/core": minor
"@usine/durable": minor
"@usine/server": minor
---

An agent that continues after a server restart is told what it lost: "The server restarted. Your background commands stopped and `/tmp` is empty." Outside a container, where `/tmp` stays, the message names only the background commands. Such a continuation doesn't count toward the limit of three continuations within ten minutes, so an attempt survives any number of restarts. The transcript shows **Server restarted** where the conversation continues, from the new optional key `serverRestarted` of `SessionStarted`.
