---
"@usine/engine": minor
---

`RunEngine.handover` closes attempt admission and waits, at most `HANDOVER_LIMIT`, until no attempt prepares its checkout, reattaches, or finishes, without waiting for running agents. `attemptPhases` says what each open attempt does, `deferForUpgrade` defers new attempts without waiting for the running ones, and `startedAt` is the start of the engine. A host that provides `RunEngineHold` holds startup recovery: the runtime builds, but the engine drives no run and calls the executor for none until the effect completes.
