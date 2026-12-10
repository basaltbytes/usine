---
"@usine/engine": minor
---

`LoopSubscriptions` (`@usine/engine/loop-subscriptions`) stores when each loop last became subscribed to its stream, with its trigger key, in the new table `usine_loop_subscriptions`. `subscribe(triggers)` returns each loop's `since`, which moves when the loop is first recorded or its key changes, and `since(loop)` reads it. `LoopControl.unpause` moves `since` too. The engine layers provide `LoopSubscriptions`.
