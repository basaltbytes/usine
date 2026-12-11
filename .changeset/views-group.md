---
"@usine/api": minor
"@usine/core": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The web UI reads its pages from the new `views` group, one endpoint per page under `/api/views`, instead of choosing a shape of an operator read with the `X-Usine-View` header, which the server no longer reads. The views are `navigation`, `attention`, `overview`, `project`, `projectBoard`, `taskPage`, `taskHistory`, `run`, `configuration`, `desk`, and `pullRequestFiles`. Each needs `read`, answers for the caller, and carries the `x-usine-stale-on` entry of the read that it replaces; no MCP tool is built from the group.

Each operator read now has one schema for its one shape: `overview` answers `OverviewSummaryView`, `project` `ProjectSummaryView`, `task` and `projectTask` `TaskSummaryView`, `configuration` `ConfigurationSummaryView`, `desk` `DeskPage` with a required `omitted`, `detail` `RunBriefView`, and `pullRequestFiles` the new `FileChangesPage` of `@usine/core/files`, with a required `total` and `nextOffset`. `FileChanges` no longer has them. A board lane's `totalItems` is required, and `cardedItemKeys` moves from `BoardView` to the new `PagedBoardView`. `FactoryOverview` no longer has `identities`, which `NavigationView` has. `ProjectView` requires `runs` and `labels`, and `TaskView` its `runsTotal`, `comments`, `attemptChanges`, `runLanes`, and `outputs`. `@usine/api/changes` drops `ViewStaleness`, and a `ReadKey` is an operation ID only.

`Operator.task(repository, item)` reads the full task, without a depth, and the new `Operator.taskSummary(repository, item)` reads its summary without reading the comments, attempt changes, run lanes, and outputs. `usine status` and `usine stop` read the new views, and fall back to the header on a server that answers HTTP 404 for them.
