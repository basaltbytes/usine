---
"@usine/durable": minor
---

A `StubChild` of `@usine/durable/testing` that isn't held goes on after a `reply` that only answers operator input, as a real session does. Its next `reply` is the report. A `reply` that starts with a report marker, such as `[usine:outcome passed]`, is the report at once. A child restored with an idle report, without a hold, a pause, or an unread message, returns that report at launch.
