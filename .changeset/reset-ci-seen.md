---
"@usine/engine": minor
---

`CycleBudgetReset` has `ciSeen`, and `CycleBudgets.markResetsSeen` records that a CI reconcile has seen pending resets, each for its item and generation only. A migration adds `reset_ci_seen` to `usine_item_cycle_budgets`; `CycleBudgets.reset` sets it to false with `reset_pending`, and a reset that is pending at the upgrade starts unseen.
