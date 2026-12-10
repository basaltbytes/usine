---
"@usine/core": minor
---

New subpaths for the plugin contract. `@usine/core/plugin` declares `PluginName`, `StreamName`, `HostServiceName`, and `SourceFailure` with its `RepairAction` and `SourceFailureCause`. `@usine/core/message` declares the message catalog format: `MessageCode`, `MessageTemplate`, `MessageEntry`, `checkEntry`, `renderMessage` (ICU MessageFormat, rendered with `intl-messageformat`), and `coreNamespaces`. `@usine/core/factory-event` reserves `FactoryEventKind`, which has no kind yet. The schemas that a plugin names move to core: `Source` and `Environment` with its parts to `@usine/core/expression`, the submission results (`SubmissionResult`, `Claimed`, `Queued`, `Suppressed`, `Ignored`, `CycleBlocked`, `IgnoreReason`) and `RevokeScope` to `@usine/core/run/submission`, `DeclaredLabel`, `GitHubLabelColor`, `RepositoryLabel`, `RepositoryLabelName`, `RepositoryLabelColor`, and `InvalidItemLabelsError` to `@usine/core/label`, and `CursorKey` to `@usine/core/cursor`.
