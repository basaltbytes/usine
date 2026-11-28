---
"@usine/durable": minor
---

`layer` from `@usine/durable/testing` without a scripted parent provides the event-driven coordinator as `AttemptRuntime`, with stub children and an in-memory attempt journal. `layer({ journal })` runs it on another attempt journal, so a test can simulate a restart. A stub child whose request restores a pause now starts paused.
