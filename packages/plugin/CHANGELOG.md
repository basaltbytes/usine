# @usine/plugin

## 0.1.0

### Minor Changes

- 473b47b: `ItemProjectionReader.unsettled` and `TriggerIntake.unsettled` return item keys and stored payloads together. `GitHubPolling.checkOpenIssues` compares the stored update times with GitHub and reports changed and missing issues separately in one batched check.
- b26993c: `@usine/core/message` no longer has `coreNamespaces`, since the core's catalog is in `@usine/api/messages`, which computes it with the new `messageNamespaces(entries)`; `@usine/plugin/message` no longer re-exports it. `checkEntry` refuses `number`, `time` and `selectordinal` arguments beside `date`, and accepts an entry whose data has no field. `renderMessage` escapes the Markdown of a string argument only where the sentence shows it, so a `select` on a value with an underscore matches. `renderMessageResult` renders without an effect, and `plainText` removes a sentence's Markdown escapes. `@usine/core/merge` no longer has `mergeRefusalMessage` and `mergeRefusalReason`; they are in `@usine/api/messages`.
- c095ea5: The `github` plugin's source uses only the plugin contract and the `github` host service: it reads its loops and repositories from its subscriptions, creates declared labels and keeps the label catalog in its cursor, and checks its settings, refusing webhooks with a personal identity at `webhooks.mode`. `@usine/github/items` and `@usine/github/failure` hold the item formats and failure helpers that the core and the plugin share, including `latestPollAt` and `failureGotToken`, the one rule for whether a failed request got the token, `RefreshHint.Item` names its stream, the supervisor starts a running plugin again when its settings change, and `@usine/orchestrator/label-reconciler` is removed.
- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.
- 1736da4: Loops can give agents plugin tools through `tools`, restrict each tool with `with`, and set a per-attempt `tool_budget`. Handlers use the plugin’s credentials on the server. The run page shows actions alongside loop effects. Failed actions appear in Needs attention without a retry option.
- 94fdae5: `@usine/plugin` is the plugin contract. A plugin is a manifest, which is data, and a layer that provides its handlers. `definePlugin` declares a plugin with its name, settings schema, secrets, egress hosts, optional host services, stream descriptors (`@usine/plugin/stream`), and message catalog (`@usine/plugin/message`). `@usine/plugin/source` declares a plugin's `TriggerSource`, provided through the `Sources` handler service, and the `TriggerIntake` it hands observations to. `@usine/plugin/host` declares the host services every layer receives: `PluginSettings`, `PluginSecrets`, `PluginHttp`, which follows redirects itself and refuses every request and redirect to a host outside the plugin's egress, `PluginCursors`, and `PluginFailures`. `manifestJson` (`@usine/plugin/manifest`) encodes a manifest as JSON and refuses one that holds a function. `@usine/plugin/testing` builds a plugin's layer against fake host services and checks the failure codes it reported against its catalog. The package depends on `@usine/core` alone; no server loads plugins yet.
- 5cf410b: A plugin can declare three more entry points. `webhook` (`@usine/plugin/webhook`) declares how the server verifies a delivery from the plugin's tool, an HMAC-SHA256 signature or a bearer token checked against one of its secrets, and the source's `delivered` handler takes each verified delivery as a signal to read again. `operations` (`@usine/plugin/operation`) declares what a signed-in person can ask the plugin to do, as data with a label, a parameters schema, a right, and a scope, and the layer provides their handlers through the `Operations` service; a failure's repair can name one. `checkSettings` (`@usine/plugin/settings-check`) checks the plugin's settings against the instance before they are saved and before the layer is built, and reads the facts of the host services the plugin lists, named as `definePlugin`'s third type argument. `manifestJson` encodes the webhook and the operations, and `checkRepairs` refuses a repair that names an operation the plugin doesn't declare.
- 586f618: A plugin's layer can provide a preflight with `preflight(check)` from `@usine/plugin/preflight`. The check ends `Passed`, `Degraded`, or `Failed` with findings, each a code of the plugin's message catalog and its data, that name what to fix.
- c095ea5: The `schedule` plugin moves to its own package, `@usine/plugin-schedule`, which depends on `@usine/plugin` and `@usine/core` only and uses only the plugin contract. Its root entry exports the plugin as default, with its stream descriptor and settings schema. `SourceContext` in `@usine/plugin/source` gains `changed`, which completes when the configuration is loaded again, so that a source that waits between reads reads its subscriptions again at once. The orchestrator registers the plugin in its composition root, and the overview prunes dismissed entries once every running source has reported its failures. The `schedule.agent_missing` failure is gone, because a loop whose agent isn't in the roster is quarantined when the configuration loads. `@usine/api/needs` no longer exports `ScheduleAgentFailure`, `ScheduleCronFailure`, `ScheduleTickFailure`, or `ScheduleFailure`.
- 58faf80: Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.

### Patch Changes

- 5cf410b: `@usine/core/message` adds `renderFromCatalog`, which builds the sentence and the title of a code's entry in a catalog from its data, and `renderTitledFromCatalog`, which also requires the entry's title; both fail with `MessageRenderError`. `checkFailureReport` in `@usine/plugin/host` now returns the title and the sentence that it rendered, and its error names the failure's key and why it didn't render.
- c095ea5: The CI reconcile runs in its own fiber of the core, independent of the GitHub plugin: every `settings.poll_interval` seconds for every repository, and at once for a repository that a source's signal or a refresh names. CI waits complete while the GitHub plugin is failed or restarting. A repository whose CI reads fail three times in a row shows **CI of <repository> not read** in Needs attention, reported by `usine` under the key `ci:<repository>`; GitHub poll failures no longer count CI reads. `TriggerIntake.resets` returns a cycle-budget reset once a CI reconcile has admitted the CI fixes it replayed, so polling acknowledges a reset only after that. `SourceStatus.refreshed` takes the refreshed repository, and `SourceStatus.hints` subscribes to the repositories that signals and refreshes name. A reconcile that dies is logged and shown as **CI reconcile failed** under `usine` with the key `ci` until a reconcile of every repository completes, and the fiber keeps running; `Orchestrator.run` dies when the supervisor or the CI fiber dies instead of running on without it.
- 586f618: A plugin can import `@usine/plugin` alone. `@usine/plugin/stream` re-exports the CEL environment of a stream (`Environment`, `ObjectType`, `ObjectField`, `TypeReference`, and `Variable`), and `@usine/plugin/source` re-exports `ItemKey` and `RepositoryName`, which a source needs to build an observation.
- Updated dependencies [3b170af]
- Updated dependencies [ef995b1]
- Updated dependencies [905f42e]
- Updated dependencies [5cf410b]
- Updated dependencies [1bc3ee2]
- Updated dependencies [67b375c]
- Updated dependencies [2102e22]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [5c4e320]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [586f618]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [3f9b7bd]
- Updated dependencies [5658c02]
- Updated dependencies [db87691]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [7555b53]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
  - @usine/core@0.11.0
