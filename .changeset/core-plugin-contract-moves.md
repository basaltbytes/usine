---
"@usine/core": minor
---

New subpaths for the plugin contract. `@usine/core/plugin` declares `PluginName`, `StreamName`, `HostServiceName`, and `SourceFailure` with its `RepairAction` and `SourceFailureCause`. `@usine/core/message` declares the message catalog format: `MessageCode`, `MessageTemplate`, `MessageEntry`, `checkEntry`, `renderMessage` (ICU MessageFormat, rendered with `intl-messageformat`), and `coreNamespaces`. `@usine/core/factory-event` reserves `FactoryEventKind`, which has no kind yet. `@usine/core/plugin` also declares the parts of a stream's descriptor that a client reads: `SettingField`, `StreamCondition`, `StreamSubject`, and `LoopKey`. More schemas that a plugin names move to core: `Environment` with its parts to `@usine/core/expression`, `RevokeScope` to `@usine/core/run/submission`, `InvalidItemLabelsError` to `@usine/core/label`, and `CursorKey` to `@usine/core/cursor`. `@usine/core/trigger` no longer exports `Stream`; a stream is named by a `StreamName`.
