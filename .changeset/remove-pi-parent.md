---
"@usine/agents": patch
"@usine/core": minor
"@usine/durable": minor
"@usine/engine": patch
"@usine/executor": patch
"@usine/orchestrator": patch
"@usine/server": minor
---

The Pi parent session is removed. Every attempt runs on the event-driven coordinator, and Pi remains a harness for children.

- `@usine/durable` no longer depends on `@earendil-works/*` packages and drops the `./harness`, `./parent`, `./gateway`, and `./backup` exports. `layer` in `@usine/durable/live` provides `AttemptRuntime` from the coordinator with the SQLite attempt journal and takes no arguments. `layer` in `@usine/durable/testing` provides the coordinator on an in-memory attempt journal with stub children; `fauxParent`, `PARENT_MODEL`, `answer`, `delegate`, `ParentStep`, and `routedRuntimeLayer` are removed. `ParentReported` and `ParentFailed` are renamed `ReportRecorded` and `FailureRecorded`.
- `@usine/core` removes `CoordinatorKind` and the `coordinator`, `parentModel`, and `parentEffort` fields of `RunSpec`. A stored `RunSpec` that has these keys still decodes. `Started.parentModel` and `Attempt.parentModel` stay for stored attempts; a new attempt has none.
- `@usine/agents`: Pi no longer declares `durable-coordination` on the orchestrator, because no Pi session runs inside the durable journal. No harness declares it now.
- `@usine/engine` no longer writes a `Started` envelope's parent model to the attempt.
- `usine up` no longer opens `.usine/durable.sqlite`, and `usine backup` and an upgrade rollback leave it unchanged. The file can be deleted. An open attempt that an earlier version started with a Pi parent isn't reattached: its checkout is salvaged, it fails as an infrastructure failure, and its run starts the next attempt on the coordinator.
- The run page no longer shows **No parent session**. It still shows the parent model of an attempt that an earlier version started with one.
