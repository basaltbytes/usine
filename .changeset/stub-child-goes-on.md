---
"@usine/durable": minor
---

A `StubChild` of `@usine/durable/testing` that isn't held goes on after a `reply` that only answers operator input, as a real session does. Its next `reply` is the report. A `reply` that starts with a report marker, such as `[usine:outcome passed]`, is the report at once.
