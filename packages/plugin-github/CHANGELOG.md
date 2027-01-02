# @usine/plugin-github

## 0.1.0

### Minor Changes

- e474c90: A **Cycle budget exhausted** entry for a pull request shows, in the web UI and the desktop app, its added and removed lines at the first run of the cycle and now, how many times the added lines grew if they grew by more than half, and a link to the latest review. `CycleBudgetNeed` has these facts in `growth` and `latestReviewUrl`, and a source plugin can report them with the optional handler `pullRequest`.
- b8d63b9: A loop on any stream can label the GitHub issues that its run opened: set `target: opened_issue` in a `github.labels` effect at an outcome. If the run ends with that outcome and reported no issue, it fails and **Needs attention** shows why.
- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.
- 586f618: The `github` plugin reads `poll_interval` and `webhooks` from its entry under `plugins.github`, and its webhook secret from `plugins.github.secrets.webhook_secret`. In `endpoint` mode, it sets the App's webhook URL to `webhooks.public_url` when it starts, and reports `github.webhook_silent` when no verified delivery arrives in ten minutes, with one log line for the silence. Outside `endpoint` mode, the server answers `POST /webhooks/github` with 404 before it reads the secret or the body. Its settings check refuses webhooks with a personal identity, which the core no longer checks, and `endpoint` mode unless `secrets.webhook_secret` names a variable that is set. The check runs at each start too, so an `endpoint` entry whose variable is unset at a start keeps the plugin stopped, with no polling, until the variable is set and the instance restarts.
- c095ea5: The `github` plugin moves to its own package, `@usine/plugin-github`, which depends on `@usine/plugin`, `@usine/core` and `@usine/github` only and reaches GitHub through the `github` host service. Its root entry exports the plugin as default, with its stream descriptors, settings schema and settings check. The orchestrator registers the `github` and `schedule` plugins in its composition root: `@usine/orchestrator/shipped-plugins` replaces `@usine/orchestrator/plugins/bundled` and exports `shippedPlugins`, `shippedStreams`, `shippedStreamCatalog` and `configuredPluginSettings`, and `@usine/orchestrator/polling-triggers` is removed. A plugin's layer and its settings check run with their host services and the optional services that their manifest lists only, and no service of the core.
- 861d35a: Agents on Claude Code and Codex now load the repository's own configuration by default: instruction files, skills, and settings, and on Claude Code also hooks and MCP servers. Pull requests from forks are excluded. Set `settings.repository_trust` to `none` to get the earlier behavior, or to `all` to include forks. `if` conditions and prompts on `github.pr` can read `item.isCrossRepository`, and the `pullRequest` handler of a source plugin must return `origin`.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.

### Patch Changes

- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- 473b47b: The board recovers missed GitHub issue edits, label changes, and closures on the first poll after startup and during periodic open-issue checks. The GitHub plugin fetches the latest issue and reevaluates its loops even when GitHub reports no repository changes.
- a9d333a: The run page and the run drawer have one short header: the issue's number and title, then the state with its time, what asks for the approval or why the run failed, the worker, the loop, and the model with the harness's icon. The rest is in a card on the state and in the **More actions** menu, where **Cancel run** asks once more in place. The sidebar of the web app has a **Running** group with what waits for you and the runs in progress, each with a card that shows the tool call in progress. Codex has the OpenAI mark. For API clients, `approvalReason` of a run and of `ApprovalNeed` is replaced by `approvalDecision`, an `ApprovalDecision` of `@usine/core/run/approval` with the condition, what decided it, and who set each label; runs opened before the upgrade have `null`. `RunningAttemptView` has `currentCall`, and `ApprovalNeed`, `RunFailureNeed`, `BackgroundWaitNeed`, and `CycleBudgetNeed` have `brain`, `worker`, and `startedAt`, with `outOfMemory` on a failure. A plugin's `approval` handler returns `labels` and `askLabel` in place of `notes`, and `required` with a `basis`.
- 58faf80: The bundled plugins declare `@usine/plugin` as a peer dependency so they use the server's copy of the plugin contract.
- 391e708: Shorten and clarify field descriptions, status messages, setup messages, and empty states across the Settings and Setup screens in the web and desktop apps.
- Updated dependencies [3b170af]
- Updated dependencies [ae9702f]
- Updated dependencies [ef995b1]
- Updated dependencies [4d9c518]
- Updated dependencies [7df6dae]
- Updated dependencies [905f42e]
- Updated dependencies [38a8040]
- Updated dependencies [5cf410b]
- Updated dependencies [473b47b]
- Updated dependencies [c095ea5]
- Updated dependencies [1bc3ee2]
- Updated dependencies [b411dc8]
- Updated dependencies [67b375c]
- Updated dependencies [4d3a5c1]
- Updated dependencies [2102e22]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [0abd87c]
- Updated dependencies [e474c90]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [4c63f56]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [4dbdfbd]
- Updated dependencies [5c4e320]
- Updated dependencies [b8d63b9]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [9d93c9f]
- Updated dependencies [344afc0]
- Updated dependencies [905f42e]
- Updated dependencies [bb72fb4]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [56ce3d3]
- Updated dependencies [586f618]
- Updated dependencies [c6903b9]
- Updated dependencies [c095ea5]
- Updated dependencies [6ea04e5]
- Updated dependencies [94fdae5]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [634ca4e]
- Updated dependencies [861d35a]
- Updated dependencies [3f9b7bd]
- Updated dependencies [5658c02]
- Updated dependencies [db87691]
- Updated dependencies [a9d333a]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [f6f5d85]
- Updated dependencies [7555b53]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [52f73d9]
- Updated dependencies [391e708]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [b971c8c]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
- Updated dependencies [bec6fea]
- Updated dependencies [354dc56]
  - @usine/core@0.11.0
  - @usine/github@0.9.0
  - @usine/plugin@0.1.0
