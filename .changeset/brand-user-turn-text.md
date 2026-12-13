---
"@usine/agents": minor
---

`RunningSession.steer` and the `send` callback of `ContinuationPolicy.recover` require `UserTurnText`. Import `taskTurn` and `operatorTurn` from `@usine/agents/continuation` to send a rendered task or operator guidance. Recovery keeps tool output in `ToolFinished` and sends only a status line for each recovered call.
