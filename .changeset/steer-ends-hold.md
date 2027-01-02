---
"@usine/server": minor
"@usine/core": minor
"@usine/agents": minor
"@usine/durable": minor
---

`Steer` takes `release: true`, which ends the session's hold in the same step. The message box of the web and desktop apps sends it in place of a `Steer` and a `Release`, so a fast answer to the message no longer ends the attempt. If the agent never reads that message, because it's cancelled or lost, the session waits for more input instead of ending the attempt with an earlier report. A restart also delivers the message before it uses an earlier report.
