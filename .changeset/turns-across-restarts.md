---
"@usine/orchestrator": minor
"@usine/core": minor
---

A supervisor turn that a restart cuts continues by itself in the same conversation, and an action that a member approved runs once. `SupervisorHandover` in `@usine/orchestrator/conversation` ends the turns of a stopping server: its `finish` waits for the running turns and the approved actions, and its `layer` can hold every turn until the server may touch its state. `conversationsLayer` requires it. A turn records how many stops cut it as `cuts`, and fails after `MAX_TURN_CUTS`. `RunView.reconnection` has the line of a running run whose server restarts, and `AttemptView.reattachedLine` the sentence of an attempt that resumed.
