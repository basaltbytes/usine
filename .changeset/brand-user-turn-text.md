---
"@usine/agents": minor
---

The `send` callback of `ContinuationPolicy.recover` requires `UserTurnText`. Import `taskTurn` and `operatorTurn` from `@usine/agents/continuation` to send a rendered task or operator guidance. Recovery keeps tool output in `ToolFinished` and sends only a status line for each recovered call.
