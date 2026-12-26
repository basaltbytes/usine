---
"@usine/orchestrator": minor
"@usine/core": minor
---

A supervisor turn that a restart cuts continues by itself in the same conversation, and an action that a member approved runs once. `SupervisorHandover` in `@usine/orchestrator/conversation` ends the turns of a stopping server: its `finish` waits for the running turns and the approved actions, and its `layer` can hold every turn until the server may touch its state. `conversationsLayer` requires it. A turn records how many stops cut it as `cuts`, and continues however many there are. A cancellation holds whenever the server stops: a running turn records who canceled it as `canceledBy` before its session stops, ends as canceled, and doesn't run again. `ConversationStore.cancel` stores that record. An answer or a failure that arrives after it is stored as canceled, without the reply, and `ConversationStore.transition` and `answer` return the turn as stored. `RunView.reconnection` has the line of a running run whose server restarts, and `AttemptView.reattachedLine` the sentence of an attempt that resumed.
