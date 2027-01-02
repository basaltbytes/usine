# @usine/orchestrator

## 0.10.0

### Minor Changes

- 3b170af: usine keeps a log of what the factory does: runs and their attempts, checks, label changes, board moves, issues and pull requests, and loop pauses, each with who caused it. `GET /api/activity` reads it page by page, with filters for the category, project, item, run, and failures, and MCP clients and the supervisor get it as the `activity` tool. An entry is kept for 90 days, and an upgrade fills the log from the runs, approvals, board moves, and merges that the database already has. The change stream announces each entry with the new kind `activity-entry`; a client built before it treats the kind as unknown and reads everything again. `GET /api/projects/:project/checks/:repository/:head` reads the single checks of a commit from GitHub. `@usine/core/activity`, `@usine/engine/activity`, and `@usine/api/activity` are new, `ItemActivity` in `@usine/engine/item-projection` turns the change of an item into entries, `BoardMoveRecord` has `movedBy`, `writer`, and `answer`, `BoardMoves.record` returns the ID of the move for the new `BoardMoves.answer`, which also adds the entry of an accepted move, `LoopLabelRecord` has `state`, and `GitHubChecks` has `all`.
- 5c4e320: The web and desktop apps warn when no connected worker offers an agent's model. A mark follows the model in the agents list, and the agent's page shows the sentence, such as "No connected worker offers claude-opus-5-6. Checked: local, eu-1." In the configuration views, an agent's `modelWarnings` has a `usine.agent_model_not_offered` message for its model and one for its `decision` model. The server compares each model with the lists that unpaused workers returned in their last preflight. Each worker preflight also reads the models of the provider that a `decision` model uses, and a failure to read them doesn't refuse a save. The warning never prevents a save, and it clears on the next read after a worker lists the model. Only instance admins get it, because it names workers.
- ef995b1: The HTTP contract that clients use is in the new package `@usine/api`, published at its own version, 0.1.0, which depends only on `@usine/core` and `effect`. `UsineApi` at its root is the whole instance API; `@usine/api/operator`, `/auth`, `/setup`, `/providers` and `/changes` hold the groups, and `/overview`, `/board`, `/task`, `/run`, `/transcript`, `/desk`, `/needs`, `/configuration`, `/statistics`, `/conversation`, `/workers`, `/upgrade` and `/github` hold the view schemas. `@usine/orchestrator/operator` no longer re-exports the view schemas, and `@usine/orchestrator/operator/http` keeps only server helpers. `@usine/core` adds `attention`, `checks`, `configuration`, `expression`, `trigger`, `files`, `pull-request` and `run/submission`, and takes the schemas that views embed from `@usine/config`, `@usine/engine`, `@usine/executor`, `@usine/agents`, `@usine/expression` and `@usine/github`, which re-export them. `ProviderStatus` and `ProviderLoginView` move from `@usine/gateway` to `@usine/api/providers`. The server answers the sign-in, setup and provider endpoints from their declared groups, so each answer is encoded with its declared schema. The wire JSON, cookies, redirects and the OpenAPI document are unchanged, with two differences in status on those endpoints: a request body over 4 MiB gets HTTP 413 with an empty body instead of HTTP 400 with an `AuthenticationError` body, and a body that doesn't decode gets HTTP 400 before the HTTP 409 and HTTP 503 checks, such as adding a member while the instance acts as a personal identity, or a setup or provider request while the server has no setup or provider service.
- b26993c: `@usine/api` publishes its contract as two files in its npm tarball: `openapi.json`, the OpenAPI document of the API, whose `info.version` is the package's version, and `messages/en.json`, the core's message catalog, where each code has its ICU MessageFormat `message`, its `title` when a notice uses it, and the JSON Schema of its `data`. `@usine/api/openapi` builds the document with `operatorOpenApi(version)`, and `@usine/api/permissions` holds the permission of every operation, which move from the server and from `@usine/orchestrator/operator/http`; `@usine/api/catalog` exports `MessageCatalogJson` and `messageCatalogJson`. A running instance serves `GET /api/catalog/messages` (permission `read`), in the new `catalog` group: the same format, with the codes of the core and of every loaded plugin. `GET /api/openapi.json` serves the document at the version of the `@usine/api` that the instance runs with. The repository no longer commits the OpenAPI document: CI compares the packed files with those of the latest `@usine/api` on npm, and fails when they differ without a minor bump of `@usine/api` in the pending changesets.
- aed3801: Members can archive supervisor conversations and filter their lists in the web UI and the desktop app. **Archive** in the menu of a conversation takes it out of that member's lists and marks it read. The conversation returns when someone posts a message or a later turn fails, or when the member selects **Unarchive**. A filter button lists only unread conversations, only archived ones, or those of the instance or one project. In the desktop app, you can bind keys to the commands `conversation.archive`, `conversation.unarchive`, `conversation.toggle-filter`, and `conversation.filter-project`. The API adds `POST` and `DELETE /api/conversations/:conversation/archive`, and `GET /api/conversations` returns `archived` for each conversation. In `@usine/orchestrator`, `ConversationStore` requires `archive` and `unarchive`, and `ConversationSummary` requires `archived`.
- 94fdae5: The trigger intake skips an item for a loop whose `backfill` is false when the item last changed before the loop became subscribed, and still stores the item's projection. `TriggerIntakes.reconcile(plugin, streams, loaded)` records each loop on the source's streams in `LoopSubscriptions` and returns the intake's subscriptions, each subscribed loop with its `key`, `backfill` and `since`, which `make` takes; the intake layer requires `LoopSubscriptions`. A GitHub loop that sets `backfill` re-reads its repositories when the value changes.
- 4d9c518: boxd workers can now set `provisioner.managed_sign_ins: true` with `provisioner.isolated: false` to run Claude Code and Codex with boxd-managed sign-ins (`boxd manage integrations connect`) instead of a gateway slot or an API key.
- 7df6dae: **Breaking**: agent files, their `decision` settings, and `settings.supervisor` have `options` in place of `effort`: write `options: { effort: high }` where you had `effort: high`. The first start moves the stored efforts, and `usine config import` refuses a folder that still has `effort`, so export the folder again or edit its files.
- 94fdae5: The GitHub and schedule streams are described as data in `@usine/orchestrator/plugins/bundled`, which exports `bundledStreams` and `bundledStreamCatalog`, the `StreamCatalog` that the runtime gives the configuration parser. The issue and pull request streams are named `github.issue` and `github.pr`, and the loop views carry these names. The runtime layers, the step executors and the configuration editor now require `StreamCatalog`, and item projections record their stream's name as their source.
- 905f42e: Each object that the operator API returns says what the caller may do with it now, in `can`: one entry per operation, allowed, or refused with a `Message` (a code, its data, and a sentence) that says why. A refused permission comes before a refused state. Runs replace `canApprove`, `canRetry`, `canResolveFailure`, `canApplyCiLabels`, `canCancel`, and `canRunAgain` with `can` entries for every run operation, and add `failureUnresolved`. Board cards carry `move`, stalled items the action that unblocks them, needs their dismissal and the operations of their buttons, loops `pause` and `unpause`, workers `runPreflight`, projects the configuration entities the member may create there and whether they may talk to the supervisor, and `GET /api/auth/session` the instance's `can` and the `grantable` grants of a token. `mergeCheck` answers `{ pullRequest, head, method, can: { merge } }`: it refuses a member without maintain with `access.denied` before it reads GitHub, and otherwise with one `merge.*` code per refusal or `merge.no_method`; `mergePullRequest` refuses with `MergeRefused` and the same code. A member's change stream sends a reset when their permissions change. A configuration entity's and a revision's entries follow the rule that the editor checks when it saves: a project's maintainer may change only its lanes, and creating or deleting a project needs instance admin. `GET /api/auth/session` becomes stale on a configuration change. `@usine/core` adds `@usine/core/message`, `@usine/core/can`, and `@usine/core/display` (`Notice`, `OpenAction`, `Field`), and `RunState.operatorActions` names its keys by operation. `boardTaskRuns` moves to `@usine/api/board`.
- b26993c: Every reason that a refused `can` entry gives now has an entry in the core's catalog in `@usine/api/messages`, and its `message` is the sentence that the entry renders from its `data`. `coreMessage(code, data)` builds such a `Message`. `access.denied` has one data shape for the API error and the `can` reason: `reason`, `permission`, `operation`, `scope` (`project`, `instance`, or `any`) and `project`, instead of the reason's `needs` and `project`; the operator policy names the project of a route that has one. `accessDenied(permission, scope, operation)` and `operationNotGranted(operation, permission)` of `@usine/orchestrator/operator` take the operation and the permission. `auth.member_required` names its `action`, and is the reason of an operation button for a credential without a member: "Sign in as a member to run this operation.", and `usine.worker_attempts_running` names what waits for the attempts.
- 09cbd14: Instance admins can send `POST /api/upgrade/check` (`operator.checkUpgrade`) to refresh the available release in Settings and `GET /api/upgrade` before the next scheduled check. The request returns the updated status without starting an installation.
- c095ea5: The CI reconcile runs in its own fiber of the core, independent of the GitHub plugin: every `settings.poll_interval` seconds for every repository, and at once for a repository that a source's signal or a refresh names. CI waits complete while the GitHub plugin is failed or restarting. A repository whose CI reads fail three times in a row shows **CI of <repository> not read** in Needs attention, reported by `usine` under the key `ci:<repository>`; GitHub poll failures no longer count CI reads. `TriggerIntake.resets` returns a cycle-budget reset once a CI reconcile has admitted the CI fixes it replayed, so polling acknowledges a reset only after that. `SourceStatus.refreshed` takes the refreshed repository, and `SourceStatus.hints` subscribes to the repositories that signals and refreshes name. A reconcile that dies is logged and shown as **CI reconcile failed** under `usine` with the key `ci` until a reconcile of every repository completes, and the fiber keeps running; `Orchestrator.run` dies when the supervisor or the CI fiber dies instead of running on without it.
- 67b375c: A conversation can run its turns on the posting member's computer. The orchestrator resolves the place of each turn to a supervisor placement, keeps a turn waiting while its computer isn't connected or runs as many turns as it can, runs the computer's tool calls with the turn's own access, and fails the turn when the computer disconnects or needs more than 10 minutes to open it. A turn runs on a computer only when the credential that posted it has all of its member's access. When a harness no longer has the conversation's session, the turn starts a new one with the earlier messages, also on the instance. A turn that reports the answers to permission requests runs where the turn that made them ran. `@usine/orchestrator/computers` keeps the members' computers, at most 20 each, and their links.
- 2102e22: A turn that waits for a computer records in `Waiting.full` whether the computer is connected and already runs as many turns as it can, and `awaitComputer` takes it. `makeComputerSeats` fails when a path that the member set has no program, or when `PATH` can't name the data folder. It runs that path and never another program from `PATH`, and its new `binaryOf` returns the program that a harness runs. `harnessReportChecks` holds the rules that a report of an agent has to meet. `@usine/orchestrator/computers` remembers the IDs of removed computers and refuses their links. `ConversationSummary.running` says whether a turn of the conversation runs.
- 905f42e: The configuration editor asks the server to read, check, and write its drafts. `POST /api/configuration/entities/:kind/:identifier/draft` reads a draft as text or form JSON without storing it and returns it in both forms with the problems of its schema, and `GET /api/configuration/templates/:kind/:identifier` returns the draft that a new entity starts from. `GET /api/configuration/capabilities` adds the entity kinds that have a form, the worker kinds, and the providers that take an API key. `GET /api/configuration/revisions/:number` returns each change's text, and its `project` query parameter keeps the changes to that project. In the web UI, a save is one request whose refusal shows each problem at its field, and every form shows the problems of its draft as the person types. `@usine/config` adds `formatConfigurationForm`, `checkConfigurationDraft`, and `parseConfigurationDraft`, and `@usine/api/configuration` adds `ConfigurationDraft`, `ConfigurationDraftView`, `ConfigurationCapabilitiesView`, `ConfigurationRevisionDetailView`, and `FlowLoopJson`.
- 45f6da1: Each revision in the configuration history lists the changed entities that the stored configuration still has, with their projects, in `existing`.
- fae950b: `mergePullRequest` takes an optional `method`, the merge method that you confirmed. When usine would merge with another method, for example because the repository's settings changed after `mergeCheck`, it refuses with `409` and `merge.method_changed`, whose data names the `expected` and the `actual` method, before it asks GitHub to merge. Without `method`, usine merges with its own choice. `@usine/core/merge` adds the `MethodChanged` refusal.
- 0c1a953: `GET /api/conversations/unread` returns the member’s unread count across readable scopes. `Conversations` and `ConversationStore` expose `unreadCount`. The web header reads this count without loading the inbox list. When you return to a tab or window, the header and open inbox refresh to show which conversations you’ve read.
- 6ea04e5: Project operators can create GitHub issues from the board, the CLI, or the supervisor. Choose a writable lane to apply its labels and trigger matching loops in one request. The supervisor shows the full issue for one-time approval and links to the published issue.
- e474c90: A **Cycle budget exhausted** entry for a pull request shows, in the web UI and the desktop app, its added and removed lines at the first run of the cycle and now, how many times the added lines grew if they grew by more than half, and a link to the latest review. `CycleBudgetNeed` has these facts in `growth` and `latestReviewUrl`, and a source plugin can report them with the optional handler `pullRequest`.
- a8cc027: **Needs attention** in the desktop app shows the title, message, and buttons that the server supplies for every entry, as the web app does. An approval also shows the number and title of its issue or pull request. **Stalled** and the stalled cards on the board show the server's one action. A button that the member can't use is disabled, with the reason as its tooltip, instead of failing after a click: this covers **Apply CI labels** and **Pick** on a failed run, and **Resume** and **Reset cycle budget** on a stalled item. **Discard leftovers** asks for confirmation before it deletes anything, on **Overview**, in the notification tray, and under **Removed workers**, which now keeps a worker until its leftovers are discarded instead of only while it runs attempts. A failed run's entry lists each action once, and a used-up cycle budget counts its refunded runs. **Run again** on a stalled item no longer opens the new run. A desktop shortcut that runs `need.operate` with `usine.apply_ci_labels`, `usine.pick_outcome` or `usine.discard_leftovers` stops working; use `need.apply-ci-labels`, `need.pick-outcome` or `need.discard-leftovers` instead. In the operator API, the notice of a `RunFailureNeed` has a `usine.retry` action for a member who may retry the run, so the web app shows **Retry** on the entry too. Both apps say **Nothing needs attention** when the list is empty.
- c095ea5: The server lends the instance's GitHub identity to plugins as the `github` host service, limited to the registered repositories. The instance keeps one GitHub backoff: a rate limit that a plugin, a merge, a Board move or the CI reconcile meets delays every later GitHub request. A request that GitHub refuses with 401, 403 or 404 asks for a GitHub access check, and Needs attention shows the GitHub token entry from the last request sent with a personal identity's token. `pluginRegistryLayer` builds the bundled plugins' registry with the host services that the runtime lends.
- c095ea5: The `github` plugin's source uses only the plugin contract and the `github` host service: it reads its loops and repositories from its subscriptions, creates declared labels and keeps the label catalog in its cursor, and checks its settings, refusing webhooks with a personal identity at `webhooks.mode`. `@usine/github/items` and `@usine/github/failure` hold the item formats and failure helpers that the core and the plugin share, including `latestPollAt` and `failureGotToken`, the one rule for whether a failed request got the token, `RefreshHint.Item` names its stream, the supervisor starts a running plugin again when its settings change, and `@usine/orchestrator/label-reconciler` is removed.
- b3cdd02: Serve the web UI from a matching package or a separate same-site host, or run the API alone. Configure the listen address and public UI URL at launch. Native clients can complete setup and sign in through browser approval with a verified return. Device tokens support narrower permissions, expiry and self-revocation. The API exports web routes and desktop addresses, configuration accepts app origins, and check runs use the public UI URL when available.
- 499b12f: Open runs reserve their item while waiting for approval, a worker or CI. Shared loops can run together until a writer queues ahead of them. A matching CI fix can start while its source waits. Queued trigger matches use the current item access mode and their saved task. Retry and run again identify the run and loop that block them.
- b8d63b9: A loop on any stream can label the GitHub issues that its run opened: set `target: opened_issue` in a `github.labels` effect at an outcome. If the run ends with that outcome and reported no issue, it fails and **Needs attention** shows why.
- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.
- 344afc0: An SSH worker whose `container.image` has a moving tag, such as `ghcr.io/basaltbytes/usine-worker:desktop`, pulls the image before each new attempt as well as at preflight, so the next attempt after a build uses the new image. A moving tag has no digit; a worker with a versioned tag or a digest pulls as before. A configuration save doesn't pull a moving tag: it checks the image on the machine. Before an attempt uses a new image, usine checks its user ID and the attempt's harness, and an image that can't run attempts holds the worker until a preflight that starts after the failure passes. When a pull changes the image, the server logs the old and the new digest, and the worker's page in the web and desktop apps shows the digest in use.
- 905f42e: Every need on `/api/overview` arrives complete: `attention` is the key that a dismissal records, `projects` lists the projects that it affects among those the reader can read, and `notice` carries its code, data, severity, title, sentence, and the buttons that open its fix, so a client draws a need of any kind without its own copy. The server writes the text of each need kind, and a GitHub token entry, a GitHub access entry whose problem names no repository, and failing access checks affect every project, so for an instance admin every project shows that it needs you while one lasts. A project's status counts only the needs that the reader receives. `GET /api/github/access`, `POST /api/github/access/check`, and setup answer each access problem as `{ problem, notice }` (`AccessProblemEntry` in `@usine/api/github`). After a dismissal, Needs attention moves the entry at once and the project badges follow the next overview read. `FIX_GITHUB_ACCESS_GUIDE` moves from `@usine/github/diagnosis` to `@usine/core/github-identity`.
- b26993c: The notices of needs and of GitHub access problems render their titles and sentences from the core's catalog in `@usine/api/messages`, and their `data` is the data of the code's entry. An access problem's notice no longer dates the installation request or the suspension; its data no longer holds the problem's JSON, which the entry's `problem` keeps. `@usine/github/diagnosis` no longer has `accessProblemCopy` and `accessProblemText`; `@usine/orchestrator/operator` exports `accessProblemText` with `accessProblemNotice`. The plugin registry reads `coreNamespaces` from `@usine/api/messages`.
- b26993c: Four kinds of the operator API can grow within a major version: needs, run states, changes, and harnesses. `@usine/api/open-union` exports `openUnion`, a tagged union whose last member matches any tag that its known members don't have. `NeedView`, a run's `RunStateView`, and the `ChangeTargetView` of a change notice are open unions, so a client decodes a member that it was built without to `{ _tag: "Unknown", tag, ...common }` (`{ kind: "Unknown", tag, id }` for a change) instead of failing the whole response: a need keeps `id`, `attention`, `projects`, `notice`, and the dismissal entries of its `can`; a run state keeps `label`; a change keeps `id`. An unknown member drops its other fields and encodes back to its wire tag, and every other union stays closed. `KnownNeedView` and `KnownRunStateView` are the closed unions that the server builds. A harness is already a kebab-case string.
  
  A run's `state` in the operator API, and the `state` of a card's `loopStates`, is now an object, `{ _tag, label }`, instead of the tag alone: `label` is the state's sentence, from the new `run.state.*` entries of the core's catalog, with the state's data, such as "Handed off to shop/fix-ci" or "Canceled: a push replaced the head". `isStale` and `isStaleAfter` make every read stale except the `"never"` ones on a change of an unknown kind, as on a reset. `isOpenTag` of `@usine/core/run` accepts any string.
  
  The web UI draws a need of an unknown kind under **Other** from its notice, with its buttons and its dismissal; shows an unknown run state's sentence, counts a run in an unknown state as open until it has closed, so its Board card keeps its run line, and offers only the actions of the run's `can` that it knows; and reads every view again on a change of an unknown kind. `usine status` reads a run's state as the tag of the object, or as the tag alone from an instance at an earlier version.
- dbfd081: **Tasks** lists an issue that a run opened as soon as usine reads it from GitHub, with that run, its time and cost, and the name of the item that it came from. **Runs without a card** shows the name of each run's item instead of its key, and links to the issues that the run opened.
- b26993c: `POST /api/operations/:operation` (`@usine/api/operations`, the `operations` group of `OperatorApi`) calls an operation of a loaded plugin, or one of the core's operations under `usine`, with the `parameters` and `repository` of its `OperationAction`, and answers a message: `operation.completed` for an operation of the core, `operation.cycle_budget_reset` with the replayed CI fix events and their count for `usine.reset_cycle_budget`, or a code of the plugin's catalog. It answers `operation.unknown` (404), `operation.parameters_invalid` (400), `operation.in_progress` (409) for a call with the same parameters while one runs, `plugin.not_running` (503), and `plugin.operation_failed` (502), and passes an operation's own refusal on as 409 with its code, data, and sentence (`OperationRefused`), such as `run.cycle_blocked` with the opened ask's `askId` when `usine.run_again` opens no run because the item's cycle budget is used up. The caller needs the operation's permission on its scope; a supervisor turn and a credential without a member can't call it, and a device token with an operation ceiling needs `operations.callOperation` and, for an operation of the core, the ID of its typed endpoint, such as `operator.retry`. A plugin's operation has 30 seconds to answer; the core's operations have no time limit, as their typed endpoints have none. The core's eleven operations, from `usine.approve` to `usine.discard_leftovers`, each call the same function as their typed endpoint after the same right check, and refuse with the same code. Each need of the table gets their buttons first in its notice, and `StalledItemView` gets `action`, the button that unblocks the item, or null. `PluginOperations.call` refuses with the new `operation.*` codes instead of `plugin.operation_unknown`, `plugin.operation_repository_unknown`, and `plugin.operation_invalid_parameters`, decodes the parameters before it checks the right, and runs one call with the same operation, parameters, and repository at a time; `register` takes no catalog, because the core's operations take their labels from the core's catalog. The web UI draws each of these buttons, in Needs attention, on the Overview's stalled items, and on Board cards, from its block and calls it through the route: it shows the outcome's sentence in a toast and a refusal's sentence beside the button, and shows a button that the member may not use disabled with its reason instead of hiding it. After an outcome, it removes the run's entries from Needs attention and reads the views again without waiting for a change notice; the button stays disabled from the click until that read ends. A call on a run is that run's pending action, so the run's other buttons, such as **Cancel run** in the entry's menu or **Approve** in the entry while the run drawer approves, are disabled until it ends. **Discard leftovers** asks for confirmation in a dialog, **Check GitHub access again** replaces the entry menu's **Check again**, and a run failure's outcomes read **Pick \<outcome\>**.
  
  A device token gains `pluginOperations`, the loaded plugins' operations that it may call, empty by default: `POST /api/tokens` and `PUT /api/tokens/:id/scopes` take it, `GET /api/tokens` and `GET /api/auth/session` show it, and a listed name admits the operation through the operations route. The list binds every device token, with or without an operation ceiling, while a browser session may call any operation that its permissions allow. A device token can't give another token a plugin operation that it doesn't list itself, or edit a token whose list holds one (`auth.operations_exceeded`). A token can list an operation only when a loaded plugin declares it (otherwise `auth.unknown_plugin_operations`, 400) and its member holds its permission in some scope (otherwise `auth.plugin_operations_exceeded`, 403); the core's `usine.*` operations are never listed, and a name listed already stays when its plugin is gone, admitting nothing. `GET /api/operations` lists the loaded plugins' operations with their labels and the JSON Schema of their parameters, and the web UI's **Tokens** page shows each token's plugin operations and lets a member pick them. The MCP tool `callOperation` (`{operation, parameters, repository}`) is offered to a token that lists plugin operations, describes each with its label and parameters, and refuses any other operation with `operation.not_listed` (403) before it calls the route. A supervisor turn's toolkit offers `callOperation` with every loaded plugin operation that needs more than `read`, or, for a message posted with a device token, with those of them that the token lists: a call becomes a permission request showing the operation's label, parameters, and repository, with the permission and scope of its descriptor; `always` is refused with `conversation.not_grantable`, and `once` runs it as the member who answered. `PluginOperations` gains `loaded` and `resolve`. A plugin's `Operation` repair of a source failure becomes an `OperationAction` with its descriptor's label and `confirm`, the failure's repository, and each reader's `can`; a repair whose operation runs on a repository gets no button on a failure that names none. An unavailable GitHub token's entry has no **Check GitHub access again** button, because it exists only without a GitHub App, which the check refuses. `operation.completed` carries the operation's `label` and reads "Done: \<label\>.".
- d241a9f: The supervisor and MCP clients read a long agent persona, loop prompt, or configuration revision in pages, with the new tools `configurationEntityText` (`GET /api/configuration/entities/:kind/:identifier/text`) and `configurationRevisionChanges` (`GET /api/configuration/revisions/:number/changes`). They replace the tools `configurationEntity` and `configurationRevision`, whose routes stay; add the new operations to a token that lists the old ones.
- 1736da4: Loops can give agents plugin tools through `tools`, restrict each tool with `with`, and set a per-attempt `tool_budget`. Handlers use the plugin’s credentials on the server. The run page shows actions alongside loop effects. Failed actions appear in Needs attention without a retry option.
- 5cf410b: The supervisor runs each plugin's settings check before it builds the plugin's layer: a problem is a failure with the setting's path and keeps the plugin stopped until its settings change, and a check without a result is reported without stopping the plugin. `PluginSettingsChecks.run` (`@usine/orchestrator/plugins/settings-check`) runs a check on a candidate configuration within ten seconds. `PluginOperations` (`@usine/orchestrator/plugins/operations`) holds the plugins' operations and the core's, registered under `usine`, and `call` checks the caller's right before it runs a handler within thirty seconds. `TriggerSources.delivered` hands a webhook delivery to a plugin's source within two seconds, and `verifySignature` (`@usine/orchestrator/plugins/webhook`) checks a delivery's signature over its raw bytes. The registry refuses an operation outside the plugin's name, with the scope `target`, or whose label isn't in its catalog, and a webhook verified with an undeclared secret. `RunningSources.attach` takes a plugin's source and operation handlers together, and `HostServices` entries can carry facts for settings checks.
- c095ea5: The `github` plugin moves to its own package, `@usine/plugin-github`, which depends on `@usine/plugin`, `@usine/core` and `@usine/github` only and reaches GitHub through the `github` host service. Its root entry exports the plugin as default, with its stream descriptors, settings schema and settings check. The orchestrator registers the `github` and `schedule` plugins in its composition root: `@usine/orchestrator/shipped-plugins` replaces `@usine/orchestrator/plugins/bundled` and exports `shippedPlugins`, `shippedStreams`, `shippedStreamCatalog` and `configuredPluginSettings`, and `@usine/orchestrator/polling-triggers` is removed. A plugin's layer and its settings check run with their host services and the optional services that their manifest lists only, and no service of the core.
- 586f618: The plugin registry is built from the plugins that the server loaded (`@usine/orchestrator/plugins/loaded`), each `Loaded`, `Refused`, or `Failed`, with `PluginRegistry.loaded`. Its catalog of plugin settings also holds the manifest of a plugin that failed after its import, and the names of every bundled plugin. `PluginRegistry.layer` and `PluginLoadError` are removed: `admitPlugins` checks each plugin that the loader imports and returns those it refuses, with the reason. A plugin that isn't loaded, or that runs through an adapter of the previous contract level (`@usine/orchestrator/plugins/adapters`), is shown as a need. The supervisor gives each plugin the settings and secrets of its entry, rebuilds only that plugin's layer when its entry changes, and runs its preflight within 60 seconds before it starts the plugin's sources. A failed preflight leaves the plugin stopped with its findings as a need, and is retried with backoff. `PluginSupervisor.preflight` runs one on demand. `TriggerSources.takesDeliveries` tells whether a running plugin's source takes webhook deliveries. `@usine/orchestrator/plugins/host` exports `pluginEntry`, which returns a plugin's entry, and `secretValues`, which reads the variables that the entry maps and treats an empty one as unset. `@usine/orchestrator/plugins/save-checks` runs the plugins' settings checks when a configuration is saved or imported. Changing a plugin's entry, or the facts of a host service that it uses, runs its check, and the problems refuse the save at `plugin:<name>`. A check without a result refuses only a save that adds or changes that plugin's entry. Adding or removing an entry, or changing its `package`, needs a restart. The core no longer reads a setting of the GitHub plugin. `@usine/orchestrator/shipped-plugins` and `@usine/orchestrator/webhooks` are removed, and the webhook silence moves into the GitHub plugin. In `@usine/api`, `SettingsView` reports `ciPollInterval` and no `webhooks`, `WebhookSilenceNeed` is removed, and `RestartBlock` gains `plugins`.
- 94fdae5: GitHub polling and schedule ticks run as the bundled `github` and `schedule` plugins. `PluginRegistry.layer(plugins)` (`@usine/orchestrator/plugins/registry`) checks the plugins at startup and provides the stream catalog, and `bundledPluginRegistry` (`@usine/orchestrator/runtime`) registers the bundled ones. `Orchestrator.run` runs `PluginSupervisor`, which builds each plugin's layer with its host services and restarts a plugin that fails, with backoff, while the others keep running. `TriggerSources` (`@usine/orchestrator/plugins/supervisor`) asks a plugin's source to re-read a repository or an item and calls its handlers with a time limit. A plugin's failures are built from its message catalog and kept in `SourceFailures`. `@usine/orchestrator/polling-triggers` no longer exports `PollingTriggers`, `@usine/orchestrator/schedule-triggers` is removed, and the GitHub cursors move under `plugin:github:`.
- c095ea5: The `schedule` plugin moves to its own package, `@usine/plugin-schedule`, which depends on `@usine/plugin` and `@usine/core` only and uses only the plugin contract. Its root entry exports the plugin as default, with its stream descriptor and settings schema. `SourceContext` in `@usine/plugin/source` gains `changed`, which completes when the configuration is loaded again, so that a source that waits between reads reads its subscriptions again at once. The orchestrator registers the plugin in its composition root, and the overview prunes dismissed entries once every running source has reported its failures. The `schedule.agent_missing` failure is gone, because a loop whose agent isn't in the roster is quarantined when the configuration loads. `@usine/api/needs` no longer exports `ScheduleAgentFailure`, `ScheduleCronFailure`, `ScheduleTickFailure`, or `ScheduleFailure`.
- 586f618: `GET /api/configuration/plugins` returns the instance's plugins. Each plugin has its package, version, contract level, adapter, load status, whether it runs, its last preflight, and its manifest. The manifest holds the settings schema, the secrets with whether each variable is set and never a value, the egress hosts, the streams, a sentence for each `uses` and `factoryEvents` entry, and the operations with the right each needs. The response also has the sentences about trust and agents' tokens. `POST /api/plugins/:name/preflight` runs a plugin's preflight on demand for an instance admin, answers an unknown name with HTTP 404 `plugin.not_found`, and answers HTTP 503 `usine.unavailable` with the `feature` `plugins`, "No plugin runs until the server's runtime starts.", before the runtime starts its plugins. `OperatorPlugins` (`@usine/orchestrator/operator`) serves both, and the OpenAPI document lists them.
- db87691: Set `charge: false` on a successful loop outcome to refund its cycle. CI fixes qualify when every failed check run and commit status also fails on the base head. Setup requests optional read access to commit statuses for CI refunds on private repositories. Each loop can refund up to three runs per item between budget resets. The fix task names those checks and the base commit. Needs attention and the desk show refunded runs separately.
- 861d35a: Agents on Claude Code and Codex now load the repository's own configuration by default: instruction files, skills, and settings, and on Claude Code also hooks and MCP servers. Pull requests from forks are excluded. Set `settings.repository_trust` to `none` to get the earlier behavior, or to `all` to include forks. `if` conditions and prompts on `github.pr` can read `item.isCrossRepository`, and the `pullRequest` handler of a source plugin must return `origin`.
- 3f9b7bd: Project operators can rerun GitHub Actions workflows from **Needs attention**, `usine rerun-workflow`, or a supervisor permission request. The new `operator.rerunWorkflow` endpoint supports all jobs or failed jobs and their dependents. The GitHub App needs the optional `actions: write` permission. After incomplete CI passes on the same head, usine applies the recorded completion labels and resolves the failure.
- 5658c02: When GitHub, a worker, or its provider can't be reached while an attempt reattaches after a restart, usine tries again until it answers or a member cancels the run. The attempt keeps its worker slot, checkout, and conversation, and the run shows that it is reconnecting, with the last error (`RunView.reconnecting`). Before, the first temporary error ended the attempt. The new instance setting `settings.max_reattach_minutes`, unset by default, limits the time; when it passes, the attempt fails and the log names the limit and the last error. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. A provisioned machine from before the restart stays until usine has checked it for the attempt's checkout, also while the provider answers 404 for the machine but still lists it. In `@usine/executor`, `Executor` has the new method `maxReattachMinutes`, and `prepare` takes the retry of a reattachment as an optional second argument. `StepExecution` in `@usine/engine` has the new field `itemKey`. `MachineUnavailableError` has the new field `finding`, which tells a machine that is gone or a refused token from a failure that can pass, and `WorkerMachines.adopt` holds a machine without asking its provider.
- f0ec7b5: The orchestrator publishes a `configuration` change notice each time that the supervisor becomes ready or its reason changes. A message that arrives after a failed startup check starts a new check before the orchestrator refuses it.
- db87691: Needs attention lists a session’s remaining background work after its answer has waited 15 minutes. Operators can select **Return the answer now** to stop that work and return the stored answer. The default wait remains unlimited.
- 2c5074c: **Run again** and **Edit and run again** refuse an agent whose `workers` have no worker in common with the loop's, with a message that names both lists. Before, the new run opened and never got a worker.
- a9d333a: The run page and the run drawer have one short header: the issue's number and title, then the state with its time, what asks for the approval or why the run failed, the worker, the loop, and the model with the harness's icon. The rest is in a card on the state and in the **More actions** menu, where **Cancel run** asks once more in place. The sidebar of the web app has a **Running** group with what waits for you and the runs in progress, each with a card that shows the tool call in progress. Codex has the OpenAI mark. For API clients, `approvalReason` of a run and of `ApprovalNeed` is replaced by `approvalDecision`, an `ApprovalDecision` of `@usine/core/run/approval` with the condition, what decided it, and who set each label; runs opened before the upgrade have `null`. `RunningAttemptView` has `currentCall`, and `ApprovalNeed`, `RunFailureNeed`, `BackgroundWaitNeed`, and `CycleBudgetNeed` have `brain`, `worker`, and `startedAt`, with `outOfMemory` on a failure. A plugin's `approval` handler returns `labels` and `askLabel` in place of `notes`, and `required` with a `basis`.
- d46eda4: When a turn of a supervisor conversation can't reopen the saved harness session, the new session's prompt starts with the earlier messages: each member message with its author and the names of its attachments, and each answer, up to 100,000 characters. The supervisor is told how many older messages were left out. The web UI and the desktop app show a line above that turn: **The supervisor started a new session. Earlier messages were sent again, without tool results.** The line says so when the messages were too long to send, or when the turn ended before the harness confirmed the new session. In the API, each turn of a conversation has `notice`, which is null or a catalog message such as `conversation.session_restarted`. In `@usine/core`, a turn that started can have `restarted` (`starting`, `replayed`, or `omitted`), which `restartTurn` sets.
- 58faf80: Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.
- 94fdae5: `SourceFailureNeed` (`@usine/api/needs`) replaces `PollFailureNeed`, `PreflightFindingNeed`, and `ScheduleFailureNeed`: the overview shows one per current failure of a plugin's source, and of the core's own `usine` failures, with the ID `source-failure:<plugin>:<key>`, the plugin as `source`, and the `SourceFailure` with its title, sentence, severity, and repairs. A failed poll, a declared label that couldn't be created, and a failed schedule are failures of the `github` and `schedule` plugins (`github.poll_failed`, `github.label_not_created`, `schedule.agent_missing`, `schedule.cron_failed`, `schedule.tick_failed`), and the label failure offers a **Labels** button. A member's view leaves out a failure whose `Failure` cause names another failure of the same plugin that the view holds, and one whose `Refusal` cause a GitHub access or GitHub token entry of the view explains; every failure still marks its project. Because the IDs change, an entry that a member dismissed shows again once after the upgrade.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
- e76b0ec: `usine up` starts whether or not its workers answer. Before, the server exited when every worker failed its startup check, and one worker that hung kept the attempts of all workers waiting for up to 10 minutes. Each startup check now runs in the background for at most 60 seconds, and the attempts on a worker resume as soon as that worker's check passes. A worker whose check fails or runs out of time is unavailable, with the reason, and usine checks it again after 1, 2, 5, and 10 minutes. `usine up` prints `Worker <name> is unavailable:` with the reason for each one. The attempts of a worker that ran out of time keep their slots, checkouts, and machines until the worker answers, and an attempt reconnects once its worker passes a check. `GET /api/ready` returns HTTP 200 once the routes are installed, without waiting for worker checks or attempt recovery. When the provider of a provisioned worker doesn't answer its check, the check tries again up to twice, unless it has already taken 5 seconds. In `@usine/engine/step-executor`, `WorkerStartupChecks` is the service through which a host tells the engine when a worker's startup check ended; without it, the engine treats every worker as checked. `WorkerStatus` in `@usine/orchestrator` has the new field `startupFailures`. The new entry point `@usine/executor/check-limit` exports `withinCheckLimit` and `isUnansweredCheck`.
- 3ce5368: The SQLite store subpaths export their migration ledger: its table and the names of its migrations. Pass these ledgers to `pendingMigrations` of `@usine/engine/local-sqlite` to check a whole runtime store.
- 94fdae5: `StreamView` (`@usine/api/configuration`) and `streamView` (`@usine/orchestrator/operator`) describe a stream to a client: its descriptor's name, label, setting fields with their defaults, subject, condition rule, labels, pull request and `backfill` flags, the keys a loop on it may set, and the CEL environment of a loop's expressions on it. `configurationCapabilities` returns one per registered stream in `streams`. `LoopFileView` and `LoopSummaryView` replace `cron` and `timeZone` with `settings`, the trigger's settings as its stream encodes them, and add `backfill`, which is null when the loop takes its stream's default.
- cfdb0ee: Attach screenshots and files to supervisor conversations by pasting, dropping, or selecting them in the message box. Readers can preview images and download files. Each turn receives supported content directly or a path to the file in its workspace on either placement.
- 50e4ee3: Instance admins can start supervisor turns from matching factory events and repository items. Rules start paused, use their saver's current access, and share an optional daily limit. New and upgraded instances have no rules by default.
- 21df170: Needs attention links to supervisor requests you can answer. Project maintainers can allow edits to lanes alone. An unexpected failure in an allowed call reaches the follow-up turn, which can read individual stored results and errors when the prompt shortens them.
- 4e6d595: Instance admins can set standing instructions for the supervisor in **Instance > Settings > Supervisor persona** or with `settings.supervisor_persona` in YAML. Changes appear in settings history and apply to the next turn in every conversation.
- 94fdae5: GitHub polling and schedule ticks hand what they observe to a trigger intake, which evaluates each item for its loops from the stream's descriptor, submits the matches, stores the item's projection, and reports a loop that can't evaluate an item as a failure of the observing source, keyed `evaluation:<loop>:<item key>`. A poll cycle and a schedule cycle no longer list these failures; Needs attention shows each one once, and it goes when the loop evaluates the item, the item is gone, or the loop is paused, removed or changed. `PollingTriggers.layer` and `ScheduleTriggers.layer` require the intake, and `evaluateTrigger` and `evaluateTriggerOnEach` read an item's labels with the labels handler of its stream's source. Dedup keys and Run IDs don't change.
- 94fdae5: The recheck of a queued Event reads the item through the source of its loop's stream: `TriggerSources.current` calls the source's `current` handler within five seconds, and the trigger's labels and `if:` are evaluated again on what it returns. A gone item revokes the Event; a source that can't tell, doesn't answer or isn't running opens a trigger match with its settings, and a handler that doesn't answer shows as a source failure of its plugin. The `github` plugin's `current` reads the issue or pull request from GitHub, and a CI fix is still rechecked against its pull request's head by the CI module. `TriggerSources.layer` (`@usine/orchestrator/plugins/supervisor`) now provides the sources' handlers apart from `PluginSupervisor.layer`, which requires it, and `engineItemChecksLayer` (`@usine/orchestrator/runtime`) requires `TriggerSources`. The desk's poll times and the configuration's last hint read what the `github` plugin reports to the core: the time of its last full read of each repository, and the time of its last signal or re-read request. The GitHub source stores the label catalog with the labels it creates, and closes the Asks of closed items, through its trigger intake.
- 91b8765: A supervisor turn that a restart cuts continues by itself in the same conversation, and an action that a member approved runs once. `SupervisorHandover` in `@usine/orchestrator/conversation` ends the turns of a stopping server: its `finish` waits for the running turns and the approved actions, and its `layer` can hold every turn until the server may touch its state. `conversationsLayer` requires it. A turn records how many stops cut it as `cuts`, and continues however many there are. A cancellation holds whenever the server stops: a running turn records who canceled it as `canceledBy` before its session stops, ends as canceled, and doesn't run again. `ConversationStore.cancel` stores that record. An answer or a failure that arrives after it is stored as canceled, without the reply, and `ConversationStore.transition` and `answer` return the turn as stored. `RunView.reconnection` has the line of a running run whose server restarts, and `AttemptView.reattachedLine` the sentence of an attempt that resumed.
- b971c8c: `options.effort` is optional in an agent, its `decision`, and `settings.supervisor`: without it, the harness uses its own default effort, which the apps show as **Default**. **Breaking**: the brains in the views of the operator API have `options`, a list of `{ id, label, value, valueLabel }`, in place of `effort`, which is now the option with the ID `effort`.
- b26993c: The web UI reads its pages from the new `views` group, one endpoint per page under `/api/views`, instead of choosing a shape of an operator read with the `X-Usine-View` header, which the server no longer reads. The views are `navigation`, `attention`, `overview`, `project`, `projectBoard`, `taskPage`, `taskHistory`, `run`, `configuration`, `desk`, and `pullRequestFiles`. Each needs `read`, answers for the caller, and carries the `x-usine-stale-on` entry of the read that it replaces; no MCP tool is built from the group.
  
  Each operator read now has one schema for its one shape: `overview` answers `OverviewSummaryView`, `project` `ProjectSummaryView`, `task` and `projectTask` `TaskSummaryView`, `configuration` `ConfigurationSummaryView`, `desk` `DeskPage` with a required `omitted`, `detail` `RunBriefView`, and `pullRequestFiles` the new `FileChangesPage` of `@usine/core/files`, with a required `total` and `nextOffset`. `FileChanges` no longer has them. A board lane's `totalItems` is required, and `cardedItemKeys` moves from `BoardView` to the new `PagedBoardView`. `FactoryOverview` no longer has `identities`, which `NavigationView` has. `ProjectView` requires `runs` and `labels`, and `TaskView` its `runsTotal`, `comments`, `attemptChanges`, `runLanes`, and `outputs`. `@usine/api/changes` drops `ViewStaleness`, and a `ReadKey` is an operation ID only.
  
  `Operator.task(repository, item)` reads the full task, without a depth, and the new `Operator.taskSummary(repository, item)` reads its summary without reading the comments, attempt changes, run lanes, and outputs. `usine status`, `stop`, `restart`, and `upgrade` read the runs from `GET /api/views/navigation` and the gateway variables from `GET /api/views/configuration`, with no fallback. An instance of an older release answers HTTP 404 for them: `usine restart` and `usine upgrade` then stop it without checking its running attempts and gateway variables, `usine stop` doesn't name the runs that its drain waits for, and `usine status` shows the runs as unknown. Each command prints a line that says that the running usine is older than the CLI's release.
- bec6fea: Agents and loops accept an optional `workers` list of configured workers, and a run uses only the workers that both its agent and its loop allow. **Edit and retry** refuses to change a run's agent when either agent sets `workers`.

### Patch Changes

- 5f0be5a: The approval entry in **Needs attention** names and links the item of a run on a plugin's stream, such as a Sentry issue, in the web and desktop apps. For API clients, `ApprovalNeed` has this item in the new field `source`.
- 27d95d8: Task pages, history, run lists, and pull request merge checks reuse the cached project board. Opening a task loads item details and run history only for the members of its card.
- 38a8040: A CI attempt whose jobs GitHub canceled, such as one that a watchdog canceled or whose job reached its time limit, is no longer recorded as a CI failure. The run starts no fix, spends no cycle, and waits for a rerun until the CI timeout. When the rerun passes, usine applies the completion labels. Without a rerun, the run needs attention, but statistics don't count it as an agent failure. A run's only failed job counts as a gate job, which starts no fix, if the workflow file lists a canceled or unfinished job in its `needs`, directly or through skipped jobs. A green check rollup no longer applies the completion labels while a workflow run on the head has failed. `WorkflowJob` in `@usine/github/checks` has `canceled` and `needs`, and its `failed` excludes canceled jobs. Job IDs in `@usine/github/checks` have the brand `WorkflowJobId`, and run IDs `WorkflowRunId`. `CiIncomplete` has `canceled`, and `InfraFailure` has `ciCanceled`.
- 473b47b: `ItemProjectionReader.unsettled` and `TriggerIntake.unsettled` return item keys and stored payloads together. `GitHubPolling.checkOpenIssues` compares the stored update times with GitHub and reports changed and missing issues separately in one batched check.
- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- e9ffe29: An instance that stops while a member's computer is connected now stores the time it last saw the computer, and no longer logs `Member store operation failed` and `Computer's last connection not stored`. The computer connects again after the restart, without a new sign-in.
- 4d3a5c1: A computer that finds a change in its agents after it connected with an earlier report says `Hello` again on the same link. The instance stores that report, and a check that a member asked for at the same time still waits for its own result. The link protocol stays at version 1: an instance from before this change ignores the second `Hello`, and **Check again** updates it.
- 2102e22: `@usine/api/computer/sentences` holds what the web and desktop apps say about where a conversation runs, such as "Waiting for MacBook Pro to connect.", in `sentences.json`. `sentence(key, values)` returns one of them. `@usine/api/computer/agents` decides whether an agent can run and what the apps say about it: `GET /api/computers` now has `available` and `line` for each computer and each of its agents. A turn that waits says in `full` whether its computer runs as many turns as it can. `GET /api/conversations` says in `running` whether a turn of a conversation runs, also while a later message waits. The view of a turn on a computer no longer has the folders of its member (`cwd` and `home`).
- 4d3a5c1: A turn on a computer records its sign-in in `ranOn` once the computer has opened the turn's seat, instead of when the turn starts. After a lost connection, `usine computer` opens the seat only after it has checked Claude Code and Codex again and reported what changed, so the turn and its usage name the sign-in that the turn runs with, also when the instance can't store that report. While a computer is connected, the instance shows its last report. The new `signInTurn` in `@usine/core/conversation` records it.
- c400b70: The credential holder that keys a provider capacity group comes from the provider of the attempt's model, as the executor's credential route does. Behind a gateway that holds only the OpenCode Go key, an OpenCode attempt on an OpenAI model is grouped under its worker, whose key it uses, so two such workers no longer share a capacity wait. `CredentialHolderOf` in `@usine/core/worker` takes the brain's harness and model instead of the harness.
- 20cb5a5: The configuration API converts plugin drafts between form values and YAML. It checks package names and secret environment variable names before save and preserves plugin settings when you switch editors in the desktop app.
- 815d72c: `ConversationStore.unarchive` logs at Info, with the conversation and member IDs, when the member has no archive of the conversation to remove.
- 35b163b: `memoryConversationStoreLayer` fails with `ConversationStoreError` when `append` gets a turn of a conversation that it doesn't store, as the SQLite store does, instead of dying.
- 9d93c9f: The web and desktop apps suggest the models of the chosen harness and the efforts of the chosen model, with a description where the catalog has one. The new `GET /api/configuration/models` returns the catalog, `@usine/core/agent/model-catalog`, and replaces `efforts` in `GET /api/configuration/capabilities`.
- 5f79890: A failure of the run that opened an issue marks only the task of the run's own item as needing attention, not the issue that it opened. The card of that issue no longer shows the failure or offers actions on the run.
- c948f16: A save no longer runs the settings check of an installed plugin whose entry was removed. The check could refuse a later change of `github.identity`.
- 3de341b: An instance starts when one of its installed plugins doesn't load or refuses its stored entry, also when a supervisor rule listens to that plugin: the rule shows **Not loaded** and works again once the plugin loads. `usine plugin remove` refuses while a supervisor rule listens to the plugin, and when the stored configuration can't be read, the message names each problem. In `@usine/config`, the plugin catalog that `makeConfigParser` takes now requires `loaded`, the names of the loaded plugins.
- 56ce3d3: A loop on a stream of a plugin that isn't loaded shows **Plugin not loaded** instead of a list of registered streams, with the new `stage` `plugin` in its `ConfigFileError`. `usine status` and `usine plugin list` show the plugins that aren't loaded, and `usine config export` names the loops and supervisor rules that it leaves out.
- bad55c7: On the page of a plugin, **External hosts** shows the host that a setting gives, such as `sentry.io`, instead of the setting's name, and **Origin** is **Declared** for a plugin that isn't bundled. `egress` in `GET /api/configuration/plugins` has the same hosts.
- 5bdf6a5: **Retry with current agent** refuses a run that was edited to another agent when that agent, or the agent that the run opened with, sets `workers`, as **Edit and retry** does.
- 951c06e: The lists of running work in the web and desktop apps name a run on a plugin's item, such as a Sentry issue, by the item instead of the loop. For API clients, `RunningAttemptView` and `RunFailureNeed` have this item in the new field `source`.
- 45eeae7: A running supervisor turn stops when the token that posted its message is revoked or expires, or when its member is removed. The server checks at each usine tool call, every 30 seconds, and before it accepts the answer. The turn fails with the reason, such as "The token that posted this message was revoked or expired.", instead of storing an answer. Reduced permissions still refuse only the calls that need them. `MemberTurns.run` in `@usine/orchestrator/conversation/access` can fail with `TurnAccessError`.
- 1e1b721: The supervisor checks the item and destination before asking a member to allow a board move. Both move endpoints accept a writable lane ID or a unique lane name. Lane errors list the writable IDs or explain how to configure a writable lane. When an approved call fails, the conversation shows the API error message.
- 0baa705: usine prepares the supervisor sandbox image only when you set `settings.supervisor`. Instances without a supervisor skip image pulls and the associated warnings. You can configure a supervisor while usine is running. Clearing the setting cancels an active pull and stops retries.
- 52f73d9: A supervisor turn whose conversation couldn't be saved after the answer now keeps the whole answer readable, and says that the answer is complete and that a later turn may not remember it. usine also tries again to store the end of a turn when the database fails for a moment, runs a turn whose end it couldn't store again before the messages after it, and stops a turn at once when its events can't be stored.
- 391e708: Shorten and clarify field descriptions, status messages, setup messages, and empty states across the Settings and Setup screens in the web and desktop apps.
- Updated dependencies [3b170af]
- Updated dependencies [5c4e320]
- Updated dependencies [65ca26d]
- Updated dependencies [a6e76f2]
- Updated dependencies [ae9702f]
- Updated dependencies [dd0b939]
- Updated dependencies [ef995b1]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [5f0be5a]
- Updated dependencies [aed3801]
- Updated dependencies [d240734]
- Updated dependencies [dd0b939]
- Updated dependencies [4d9c518]
- Updated dependencies [7df6dae]
- Updated dependencies [68fd65f]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [38a8040]
- Updated dependencies [22ce795]
- Updated dependencies [5cf410b]
- Updated dependencies [09cbd14]
- Updated dependencies [473b47b]
- Updated dependencies [38713ac]
- Updated dependencies [c095ea5]
- Updated dependencies [08a7b86]
- Updated dependencies [1bc3ee2]
- Updated dependencies [b411dc8]
- Updated dependencies [14edee7]
- Updated dependencies [50f06bb]
- Updated dependencies [d4f63fe]
- Updated dependencies [4d3a5c1]
- Updated dependencies [4d3a5c1]
- Updated dependencies [2102e22]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [4d3a5c1]
- Updated dependencies [2102e22]
- Updated dependencies [905f42e]
- Updated dependencies [45f6da1]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [93a9fa8]
- Updated dependencies [0c1a953]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [6ea04e5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [0abd87c]
- Updated dependencies [e474c90]
- Updated dependencies [499b12f]
- Updated dependencies [01454c8]
- Updated dependencies [20cb5a5]
- Updated dependencies [11894db]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [91b8765]
- Updated dependencies [4c63f56]
- Updated dependencies [94fdae5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [94fdae5]
- Updated dependencies [76fec66]
- Updated dependencies [4dbdfbd]
- Updated dependencies [93a9fa8]
- Updated dependencies [5c4e320]
- Updated dependencies [3609688]
- Updated dependencies [12fbfdf]
- Updated dependencies [b3cdd02]
- Updated dependencies [76fec66]
- Updated dependencies [94fdae5]
- Updated dependencies [499b12f]
- Updated dependencies [b8d63b9]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [94fdae5]
- Updated dependencies [08a7b86]
- Updated dependencies [9d93c9f]
- Updated dependencies [bb72fb4]
- Updated dependencies [344afc0]
- Updated dependencies [905f42e]
- Updated dependencies [bb72fb4]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [35b163b]
- Updated dependencies [dbfd081]
- Updated dependencies [5f79890]
- Updated dependencies [5cf410b]
- Updated dependencies [b26993c]
- Updated dependencies [d241a9f]
- Updated dependencies [3ce5368]
- Updated dependencies [35b163b]
- Updated dependencies [693902a]
- Updated dependencies [b77f42a]
- Updated dependencies [1736da4]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [586f618]
- Updated dependencies [3de341b]
- Updated dependencies [56ce3d3]
- Updated dependencies [bad55c7]
- Updated dependencies [586f618]
- Updated dependencies [c6903b9]
- Updated dependencies [c095ea5]
- Updated dependencies [bec6fea]
- Updated dependencies [586f618]
- Updated dependencies [5658c02]
- Updated dependencies [6ea04e5]
- Updated dependencies [94fdae5]
- Updated dependencies [905f42e]
- Updated dependencies [560eeee]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [c400b70]
- Updated dependencies [634ca4e]
- Updated dependencies [47ff678]
- Updated dependencies [76fec66]
- Updated dependencies [b26993c]
- Updated dependencies [861d35a]
- Updated dependencies [3f9b7bd]
- Updated dependencies [c095ea5]
- Updated dependencies [91b8765]
- Updated dependencies [6b4bd8f]
- Updated dependencies [5658c02]
- Updated dependencies [f0ec7b5]
- Updated dependencies [f0ec7b5]
- Updated dependencies [db87691]
- Updated dependencies [2c5074c]
- Updated dependencies [a9d333a]
- Updated dependencies [951c06e]
- Updated dependencies [8125f99]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [f6f5d85]
- Updated dependencies [27eacbd]
- Updated dependencies [f4aee42]
- Updated dependencies [94fdae5]
- Updated dependencies [7555b53]
- Updated dependencies [e76b0ec]
- Updated dependencies [3ce5368]
- Updated dependencies [be35db3]
- Updated dependencies [94fdae5]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [0baa705]
- Updated dependencies [21df170]
- Updated dependencies [4e6d595]
- Updated dependencies [52f73d9]
- Updated dependencies [391e708]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [bec6fea]
- Updated dependencies [b971c8c]
- Updated dependencies [586f618]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
- Updated dependencies [bec6fea]
- Updated dependencies [354dc56]
  - @usine/api@0.2.0
  - @usine/engine@0.10.0
  - @usine/core@0.11.0
  - @usine/github@0.9.0
  - @usine/agents@0.9.0
  - @usine/executor@0.9.0
  - @usine/config@0.10.0
  - @usine/expression@0.7.1
  - @usine/durable@0.6.0
  - @usine/plugin@0.1.0

## 0.9.0

### Minor Changes

- 8193e98: Creating another GitHub App is a supported action. In setup mode, **GitHub App can't be installed on** and **GitHub rejected the credentials of App** have **Create another App**, which asks for a confirmation, moves `.usine/github-app.json` to `.usine/github-app.replaced-<UTC time>.json` with mode `0600`, removes `.usine/github-app-setup`, and returns to **Connect GitHub** with **Create a GitHub App** selected and the organization filled in. For a stopped instance, `usine replace-github-app` does the same; it refuses while `usine up` runs in the folder, without a credential file, and while `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set. The access problem text names the command instead of the guide's manual steps, in setup, **Needs attention**, conversations, attempt failures, and `usine status`. The new setup endpoint is `POST /api/setup/replace-app`. In `@usine/orchestrator`, the `NoApp` setup state adds `replaced`. In `@usine/github`, `local-secrets` adds `setAsideLocalSecrets`.
- 7ad670c: **Needs attention** names each reason that the GitHub App can't work or can't reach a repository in the registry, under **GitHub access**, with the fix and a link that opens the GitHub page where you make it: for example **GitHub App can't be installed on Humans-Connexion** for an App that a personal account owns, with a repository of the organization `Humans-Connexion`. usine checks at startup, every 15 minutes, every minute while a problem remains, and soon after GitHub refuses a poll request with 401, 403, or 404; failed checks back off up to 15 minutes, and three in a row show **GitHub access checks failing**. An instance admin can select **Check again**, which calls the new `POST /api/github/access/check`. A member who sees a GitHub access entry no longer sees the **Poll failed** and **Label preflight failed** entries of the refusals that it explains. **Poll failed** entries get **Details**, with the whole message and its links, such as a SAML authorization link. In `@usine/orchestrator`, `NeedView` adds `GitHubAccessNeed` and `GitHubAccessCheckFailedNeed`, `RepositoryPollFailure` and `LabelPreflightFinding` add the HTTP `status` of a `GitHubApiError`, the operator exports `GitHubAccessView`, `RuntimeApp` adds the App's `inspector`, `appRuntimeGitHub` takes a `RuntimeApp`, and `gitHubAppLayer` also provides `GitHubAccessInspector`.
- 81df441: When the GitHub App can't read a repository, a supervisor turn and an attempt in that repository fail with the same text as the **GitHub access** entry in **Needs attention**, with its fix and link, instead of `The GitHub App installation has no access to "<repository>"`. For an App that the personal account `andril-huco` owns and a repository of the organization `Humans-Connexion`, the turn says that the App can't be installed on Humans-Connexion and to transfer it under **Advanced** in the App settings. The text names only that repository. Unless the last check ended less than a minute ago, usine checks the access again first, once for all the turns and attempts that fail meanwhile. `usine status` prints the last check under its `github` line, such as `access ok, checked 3m ago` or each problem with its link, from the new admin read `GET /api/github/access`. In `@usine/orchestrator`, `GitHubAccess` adds `explain`, and the Operator adds `githubAccess`.
- 45edb23: The GitHub services now sign their requests with `GitHubIdentity` from `@usine/github/identity` instead of `GitHubApp`, which keeps its API. `appIdentityLayer` from `@usine/github/identity/app` provides the identity from `GitHubApp`. `personalIdentityLayer` from `@usine/github/identity/personal` provides one that acts as the account of a personal token, which `personalTokenLayer` reads from `USINE_GITHUB_TOKEN` or `gh auth token`. `GitHubError` adds `GitHubTokenUnavailableError` to `GitHubAppError`. In `@usine/orchestrator`, `runtimeLayer` takes a `RuntimeGitHub`, the identity and the App when there is one, as its third argument; `appRuntimeGitHub`, `gitHubAppLayer`, and `personalGitHubLayer` build it. `gitHubCredentialLayer` issues attempt tokens from the identity, and SSH and Cloudflare Workers fail with `GitHubAppRequiredError` without an App.
- ec70db4: A local instance can act on GitHub as your own account instead of a GitHub App: set `github.identity: personal` in the settings document and restart. usine reads the token of your `gh` login, or `USINE_GITHUB_TOKEN`, and configuration validation refuses the setting while a worker isn't local or webhook hints are on. With a personal identity, usine enrolls the token's account as an instance admin at startup; only that account signs in, with the one-time sign-in link, and keeps its admin access. Other members keep their records and role bindings for a switch back to a GitHub App, and their browser shows why they can't sign in, with a sign-out button. The first start with the App again removes the member and binding that the personal identity added. `usine status` shows a `github` line with the account and the token's source, and `GET /api/github` returns the same facts without the token. The guide "Use your GitHub login" describes what attempts can access and how to switch back. `GitHubIdentityKind` in `@usine/core/github-identity` replaces `IdentityKind` from `@usine/github/identity`. In `@usine/config`, `UsineConfig` has `github.identity`, and `personalIdentityRefusal` explains why a configuration can't use a personal identity. In `@usine/github`, `PersonalWriter.source` names where the token comes from. In `@usine/orchestrator`, a change to `github` needs a restart while workers run, the operator API has `GET /api/github` (`GitHubIdentityView`, `gitHubIdentityView`), and the configuration editor refuses binding changes that remove the instance admin access of `KeptAdministrator`.
- d97babd: Attempts can run with a personal GitHub identity, as the operator's own account, and every attempt's token stays out of its transcript. In `@usine/core`, `WriterAccount`, `WriterAccountId`, and `WriterLogin` (a bot login or a user's login) replace `BotAccount` and `BotUserId`, a RunSpec's `botLogin` accepts a user's login, and `hasAgentSignature` tells whether a comment ends with an agent's signature. In `@usine/executor`, `CredentialProvider.issue` takes the attempt's worker (`CredentialWorker`), `WorkerCredential.username` sets the user name that git and gh in the attempt use (`x-access-token` by default), `writerLoginFor` replaces `githubBotLogin`, `CheckoutRequest.writerLogin` replaces `botLogin`, supervisor sources fetch with a `SourceCredential`, and the executor replaces the attempt's tokens with `[REDACTED]` in transcript events and in the result before they are stored. A local worker keeps each attempt's credential under `.usine/credentials/`, and `usine up` removes the folders that a crash left. In `@usine/github`, `GitHubIdentity` has a `kind`, `PersonalWriter.account` is a `WriterAccount`, `readsActors` tells whether an expression reads label actors or authors, and `GitHubItemHistory.writerChanges` replaces `appChanges`: for a user's login, it counts only the comments and reviews that end with an agent's signature. In `@usine/orchestrator`, `gitHubCredentialLayer` gives a personal identity's token only to attempts on local workers; with a personal identity, approval conditions that read label actors or authors always require approval, a run's GitHub changes leave out the operator's own label changes and unsigned comments, and `RunDetailView.personalToken` names the token's account and the run's access. `PollingTriggers`, `ScheduleTriggers`, `CiMonitor`, `triggerConditionLayer`, and `engineItemChecksLayer` require `GitHubIdentity`.
- 2764b67: With a personal identity, when usine can't use your GitHub token while it runs, for example after `gh auth logout`, **Needs attention** shows one **GitHub token unavailable** entry with the reason, the fix, and since when, instead of a **Poll failed** entry for each repository. A project member who doesn't see the entry still sees the **Poll failed** entries of their repositories. A loop with `check` gets a **Check run not posted** entry that says GitHub lets only GitHub Apps create check runs. **Instance > Members** reads `GET /api/github` and, with a personal identity, has no **Add member** form and says why. A dismissed **GitHub access** entry now stays dismissed while later checks find a problem with the same kind, App, accounts, repositories, and permissions, even when GitHub's message, a time, or a settings link changes. In `@usine/orchestrator`, `NeedView` adds `GitHubTokenNeed`, `CheckRunsWithheldNeed` adds `reason` (`withheld` or `personal-identity`) and `login`, and `PollCycle` adds `tokenUnavailable`.
- fd0e6db: Setup's **Check installation** checks the GitHub App, its installation, and each repository in the registry, and lists each problem with its cause, its fix, and a link to the GitHub page where you make the fix: the same text as **GitHub access** in **Needs attention**. For an App that the personal account `andril-huco` owns and a registry repository of the organization `Humans-Connexion`, setup stops on **GitHub App can't be installed on Humans-Connexion** with the transfer instruction and **Open advanced settings**, instead of continuing to sign-in. Setup also stops on a problem that affects every repository, such as rejected App credentials, which used to fail the check with HTTP 502. Other problems, such as a repository that the installation doesn't include, appear under **GitHub App access**, and **Open usine** stays available. In `@usine/orchestrator`, the `NeedsInstallation` setup state replaces `url` and `message` with `problems`, and `Repositories` and `Ready` add `problems`.
- dd4bdc4: Setup opens on **Connect GitHub**, which offers **Use my GitHub login** next to **Create a GitHub App**. When every worker is local and usine can use the token of your `gh` login or `USINE_GITHUB_TOKEN`, setup selects your login and shows what it means: usine acts as your account, and agents can reach every repository you can. **Continue as** followed by your login checks that your account can push to each registry repository; it lists the repositories it can't use, with the reason and the fix, and saves nothing, or it saves `github.identity: personal`, makes your account the instance admin, and signs your browser in as that account. The option is off while a worker isn't local, and shows why usine can't use the token, with **Check again**, such as when `gh` isn't signed in. With `github.identity: personal`, `usine up` serves setup mode with that reason instead of stopping, and **Create a GitHub App instead** switches the instance back to the App. `POST /api/setup/identity` saves the choice before the runtime starts; only the setup session of the one-time sign-in link, the local admin token, or the token's own account can choose the personal identity, and only the setup session's browser gets a session as that account. In `@usine/orchestrator`, the `NoApp` setup state adds `personal` (`PersonalReady`, `PersonalUnavailable`, or `PersonalNotLocal`), the `PersonalReady` and `PersonalUnavailable` states are new, and `SetupIdentityOutcome` is the result of the choice. In `@usine/github`, `PersonalWriter.workflows` says whether the token has the `workflow` scope (`WorkflowAccess`).
- 79d02d8: Before the GitHub App exists, setup looks up the owner of each registry repository on GitHub. When one organization owns them, setup fills in **Organization** in the App form and says that an owner of the organization, or a GitHub App manager in it, can create the App there, and that only an owner can install it. For a personal account, the field stays blank and the hint says to sign in to GitHub as that user; for an owner that GitHub doesn't have, such as `YOUR_ORG`, the hint asks to correct the registry and links to the new [Fix GitHub access](https://docs.usine.dev/guides/fix-github-access/) guide; for repositories on several accounts, setup warns that one installation covers one account. The `NoApp` and `MissingKey` setup states of `@usine/orchestrator` add `owners` and `repositories`.
- 69ba850: A script can now run one loop step without the server, the engine, or a runtime database. `@usine/durable/live` exports `memoryLayer`, the attempt runtime with real child sessions and an attempt journal in memory. `@usine/executor/host-login-lock` exports the lock that harness logins need. `@usine/orchestrator/loop-trigger` exports `evaluateTrigger`, `evaluateTriggerOnEach`, and `withGeneratedInstructions`.

### Patch Changes

- dd4bdc4: A blank `USINE_GITHUB_TOKEN`, in the environment or the instance `.env` file, is refused with `USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.` instead of falling back to the gh login; other blank variables still read as unset. In setup mode, operator actions fail with `GitHub isn't connected. Finish setup to use operator actions.`, which no longer names the GitHub App.
- Updated dependencies [8193e98]
- Updated dependencies [ce18ab3]
- Updated dependencies [45edb23]
- Updated dependencies [ec70db4]
- Updated dependencies [d97babd]
- Updated dependencies [b3c4361]
- Updated dependencies [dd4bdc4]
- Updated dependencies [69ba850]
  - @usine/github@0.8.0
  - @usine/config@0.9.0
  - @usine/core@0.10.0
  - @usine/executor@0.8.0
  - @usine/durable@0.5.0
  - @usine/agents@0.8.2
  - @usine/engine@0.9.1

## 0.8.0

### Minor Changes

- 6676181: A project maintainer can merge a task's pull request from its task page with **Merge**, which sends the head that the page shows and confirms the pull request, the merge method, and the head's short SHA. usine refuses the merge, and the button says why, when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head hasn't passed (usine's own check runs, such as a walkthrough, don't count), or a run of the task is queued or running. A project's `release_branches` lists the head branch patterns that usine never merges, and a repository's `merge_method` names the method, else usine uses squash when the repository allows it, else merge, else rebase. The task's history lists each merge, and usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request. The operator API adds `mergePullRequest` and `mergeCheck` at `/api/projects/:owner/:repository/pulls/:item/merge`, which `usine mcp` serves as tools; a supervisor turn's merge is a permission request that only **Allow once** answers. `@usine/core` adds `@usine/core/merge`, `@usine/github` adds `GitHubMerges` at `@usine/github/merge`, `@usine/engine` stores merges in `usine_pull_request_merges` through `PullRequestMerges` at `@usine/engine/pull-request-merges`, and `@usine/orchestrator` adds `PullRequestMerger` and `TaskView.merges`.
- 8885678: `OutputRetention` deletes, at startup and every hour, the step output bodies of items that closed or merged more than `settings.output_retention_days` ago, and deletes nothing without the setting. `TaskOutputView.prunedAt` and `SettingsView.outputRetentionDays` report the deletion time and the setting. `OperatorObservation.runOutput` fails with `StepOutputPrunedError`, which the operator API answers with `410`.
- 96e0008: A task read at the `results` depth lists the step outputs of the task's runs in `outputs`, without their content, each with its run, pull request, and whether its commit is behind the pull request head. `OperatorObservation.runOutput` reads a run's output with its stored gzip body, and fails with `StepOutputNotFoundError` for a run the caller can't read.
- 15641bd: A pull request loop can set `check`, the name of a GitHub check run, such as `usine/walkthrough`, that usine posts on the head of the pull request that started each run: in progress once an attempt starts, success when the head has a stored output of the loop from this run or an earlier one, failure when the run closes without one, and cancelled when you cancel it. Each run has one check run, whose **Details** link opens the pull request's task page, and the loop form and the Flow drawer edit the name. The GitHub App now requests **Checks: read and write**, which an installation may withhold: runs then succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. CI waits leave out the check runs that the App posts, so they never hold or fail a wait. `@usine/core` adds `@usine/core/check-run`. In `@usine/engine`, `Submission` and `RunSnapshot` add `check`, `usine_trigger_events` adds the nullable `check_name` column, and `@usine/engine/run-checks` stores each run's check run in `usine_run_check_runs`. `@usine/github` adds `GitHubCheckWriter` at `@usine/github/check-writer`, `Installation` adds `checks`, and `tokenPermissions` takes the installation's grants. `@usine/orchestrator` adds `RunChecks` and `InstanceOrigin` at `@usine/orchestrator/run-checks`.
- 105f5eb: The **Walkthrough** tab loads a changed file when the reader opens its row, so a walkthrough built with `balade build --file-content none` can hold each file's hunks and blob SHAs instead of its content, and still offers context expansion. The operator API adds `projectBlob` at `GET /api/projects/:project/:repository/blobs/:sha`, which returns a blob's text to a member who can read the project. usine caches blobs under `.usine/blobs` in the instance directory, up to 256 MB, and answers 413 for a blob over 8 MiB, 415 for one that isn't UTF-8, and 503 with `Retry-After` when GitHub limits the request rate. `@usine/core` adds `BlobSha` to `@usine/core/repository`, `@usine/github` adds `GitHubBlobs` at `@usine/github/blobs`, and `@usine/orchestrator` adds the endpoint and its error statuses.
- 81b9cc2: `WalkthroughReviewStore` in `@usine/orchestrator/walkthrough-review` stores each member's review marks on each step output, with a memory adapter and a `SqlClient` adapter. `OperatorObservation.walkthroughReview` and `saveWalkthroughReview` read and replace the calling member's marks, and `OperatorObservation.layer` now requires the store. The operator API's `walkthrough` group serves them.

### Patch Changes

- Updated dependencies [6676181]
- Updated dependencies [8885678]
- Updated dependencies [96e0008]
- Updated dependencies [8885678]
- Updated dependencies [15641bd]
- Updated dependencies [105f5eb]
- Updated dependencies [15641bd]
  - @usine/core@0.9.0
  - @usine/config@0.8.0
  - @usine/engine@0.9.0
  - @usine/github@0.7.0
  - @usine/executor@0.7.1
  - @usine/agents@0.8.1
  - @usine/durable@0.4.1

## 0.7.0

### Minor Changes

- 2cc7a34: Billing pools are data that each harness declares in the harness catalog, so a harness or a login with its own plan adds its pool without changes to usage, statistics, plan windows, or the web app. The pools that usine records stay the same: API keys, the Claude plan, and the ChatGPT plan, and stored records read as before.
  
  Usage and statistics list pools in catalog order under the labels that the catalog declares, and price usage in a plan pool as an estimate. `GET /api/configuration/capabilities` returns the catalog's `pools`, and usage, statistics, and pool warnings return each pool's `label`. A pool that the catalog doesn't declare, such as one of a removed harness, follows the declared pools under its ID, and its price is an estimate because usine can't tell how it was billed.
  
  - `@usine/core/agent/pool`: `BillingPool` moves here from `/agent/session` and becomes a branded camelCase ID that validates syntax only, like `Harness`. `PoolDescriptor` declares a pool's `id`, `label`, `billing` (`plan` or `metered`), and `windows` (`none`, `together`, or `separately`). `BillingPools` is a required service with the catalog's pools. `declaredPool(pools, id)` returns the pool that `pools` declares with that ID, or, for an undeclared pool, an `UndeclaredPool` labelled with its ID, with `billing` `unknown` and no plan windows.
  - `@usine/agents/harness`: `apiKeys` is the pool of usage billed to a provider API key. `HarnessDescriptor.pools` lists the descriptor's `HarnessPool`s, each a pool and the credential routes that determine it at admission, and `HarnessCatalog.pools` lists each declared pool once, in catalog order. The catalog refuses a pool ID that two harnesses define differently. `/pi/authentication` exports `piLoginPools`, the plan pool of each Pi subscription login that usine accepts; `requiredPiPool` and `resolvePiPool` return a `BillingPool`, and `PiPool` is removed.
  - `@usine/engine`: `RunStore` keeps an omitted window of a pool whose windows are reported `separately` in `BillingPools`, as it kept Claude plan windows before. `RunStore.layer` and the engine layers of `/local-sqlite` require `BillingPools`.
  - `@usine/orchestrator/operator`: `PoolUsageView`, `TaskPoolUsageView`, `PoolTokensView`, and `PoolLimitNeed` have a `label`. `RunUsageReader`, `OperatorObservation`, `Operator`, `TaskReader`, and `OperatorStatistics` read the pools from `BillingPools` when their layers are built, and `/board/projection`'s `projectBoard` takes the pools after its Runs.
  - `@usine/server`: provides `BillingPools` from the harness catalog for the server's lifetime.
- f8f311c: boxd workers connect to any boxd cluster. `provisioner.endpoint` sets the cluster's account endpoint, such as `https://boxd.example.com:9443`, and defaults to the hosted service at `https://boxd.sh:9443`. The driver sends account calls and `ListRegions` there, and derives the token exchange URL from it as the boxd SDK does: `https://app.<host>/api/v1/auth/token`, without the port, or the endpoint itself for a `localhost`, IP address, or `app.` host.
  
  `provisioner.region` is optional and no longer defaults to `fra`. Without it, every call goes to the endpoint, and machines start where the endpoint runs them: Frankfurt on the hosted service, or the only location of a self-hosted cluster. A region that the endpoint serves itself needs no API endpoint in the region listing. Preflight compares the snapshot's region with the region that boxd serves, and fails with advice to remove `provisioner.region` when a cluster that runs in one place lists no regions.
  
  Over TLS or to a loopback address, the driver sends the API key as the bearer. It falls back to the token exchange when boxd refuses the key as a bearer, and keeps renewing the session and retrying a call once on `UNAUTHENTICATED`. `Exec` calls carry the session too once boxd refuses the key, so a cluster behind a load balancer that terminates TLS runs commands. `provisioner.endpoint` accepts `http://` only for `localhost`, `127.0.0.0/8`, or `[::1]`, and a port only from 1 to 65535. The driver refuses to connect to a region that boxd lists at an `http://` API endpoint on another host. When boxd doesn't answer or rate-limits, the error names the URL that usine called. The operator view and the worker form show the endpoint, and the view reports a missing region as null.
- 2b3ac6b: boxd workers accept `provisioner.egress`, the complete egress allowlist of each machine: host names, `*.` wildcards, public IPv4 addresses or CIDR ranges of at most `/8`, or `none`. Like boxd, the configuration refuses an address with host bits set or one in a private, CGNAT, loopback, link-local, multicast, or reserved range. The driver sends it in the machine spec of the restore request, so each machine is created with it, and waits one second before it connects to the machine: processes that the snapshot resumes can reach hosts outside the list for up to about a second. If boxd reports the new machine unrestricted, the driver deletes the machine and retries creation. A reused machine gets the list again. Without `egress`, machines keep unrestricted egress.
  
  Behind a gateway, the configuration is refused when the list omits `*.tailscale.com`, or admits `github.com`, `api.github.com`, or the API and login hosts of a provider in `gateway.llm_providers`. Address entries aren't checked against the gateway; preflight logs a warning that names them. The operator view and the worker form show the list. `infra/boxd/egress.mjs` prints the gateway's `egress-allowlist` as `provisioner.egress`, so both enforcement points use one list.
- 095438d: boxd `provisioner.region` accepts any lowercase region id, with `fra` as the default. The boxd driver finds the region's API endpoint with `ListRegions` on `boxd.sh`, so a worker can run on a boxd deployment in your own cloud account and region. Preflight fails with a `provider` capability error that names the listed region ids when boxd lists no region with the configured id. The worker form suggests `fra` and `nyc`.
  
  If boxd doesn't answer or rate-limits while the driver connects to the region, attempt launch waits and tries again instead of failing the Worker's check, and preflight names the hosts to reach: `app.boxd.sh`, `boxd.sh:9443`, and the region's API endpoint.
- 6aa5e72: boxd workers follow how boxd restores machines. `provisioner.size` is optional and takes any `<vcpu>x<GiB>` size, such as `1x32` on a self-hosted cluster, instead of the hosted sizes only. A restore keeps its snapshot's size, so the setting only asserts it: when it is set, preflight compares the snapshot's vCPU count and memory with it and names the snapshot's size on a mismatch. Without it, preflight accepts the snapshot's size. Preflight logs the snapshot's size in `boxd provisioner verified`. `BoxdSize` is a branded `<vcpu>x<GiB>` string, and the operator view reports a missing size as null. `infra/boxd/build-snapshot.mjs --size` takes the same pattern and puts it in the temporary machine's spec.
  
  Each boxd machine is created with SSH off, since usine runs every command through `Exec`. A boxd worker ignores `provisioner.reuse`: boxd restores a machine in under a second, so every attempt gets a new machine. A stored worker that sets it still loads, and preflight warns that it has no effect and names the worker. The executor's `BoxdProvisioner` has no reuse policy and reports the ignored setting as `ignoredReuse`, `MachineDriver.assign` is optional and absent from the boxd driver, and the boxd client no longer updates labels.
- 539349e: Add boxd as an SSH provisioner with snapshot size and region checks, machine reuse, and gateway tailnet support. Add worker configuration fields and a snapshot setup guide.
- fe7ceaa: A provider capacity refusal, such as a subscription usage limit, no longer fails a run. A run waits until the reset time that the harness reports. When the harness reports none, the run waits 5, 15, and 30 minutes, then 60 minutes between tries, with no limit on the total wait. Before, three tries a few minutes apart ended every run that needed the provider, even when the limit lasted hours.
  
  One refusal marks the capacity group of the refused attempt as at capacity: its harness and model, and the holder of the credential that the harness used. Workers behind a gateway whose `llm_providers` lists the harness's provider share the gateway's group, so a refusal on one makes runs on the others wait, and an answer releases them all. Any other worker holds its own login or its provisioner's API key. Runs that need the group release their worker slot and wait without starting an attempt. At each next try, one attempt tests the group. The provider's first answer in that attempt, or the attempt's end without a refusal, releases the other runs; a notice that the harness writes itself, such as Claude Code's usage-limit message, isn't an answer. Runs on another harness or model, or with a credential that another worker or gateway holds, keep running. Each group backs off after its own refusals. A run waits for the group of its latest refusal, or for the group of the worker slot it gets next when that group is at capacity too. After a restart, each waiting run registers its refusals in that group again from the stored attempts.
  
  Needs attention shows one entry for each capacity group at capacity (`ProviderCapacityNeed`), with its worker or gateway, the time the group started refusing, its next try, and the number of waiting runs. A waiting run, including one that has no attempt yet, shows the next try of its group. While another run's attempt tests the group, a waiting run shows that its next try comes after that test. **Retry** on a waiting run starts its next attempt now, and that attempt tests the group; **Cancel run** stops the wait.
  
  - `@usine/agents`: a Claude Code usage limit without a `rejected` rate-limit report takes the latest reset time of the allowance windows that the session's reports show used up, by the same rule as Codex. Claude Code, Codex, and Pi sessions report `ProviderAnswered` at the first answer of their model provider in each harness process. `HarnessCatalog.gatewayHolds` returns whether a gateway with the given `llm_providers` holds the credential of a harness.
  - `@usine/core/worker`: `CredentialHolder` is a `WorkerCredentialHolder` or a `GatewayCredentialHolder`, by the gateway's `ssh` destination.
  - `@usine/core/agent/session`: `ProviderAnswered` reports a model provider's first answer, and `usedUpUntil` returns when the used-up rate-limit windows reset.
  - `@usine/core/attempt`: `shouldAutoRetry` takes the earlier attempts, always retries a `ProviderCapacityFailure`, and leaves capacity refusals out of the `InfraFailure` attempt cap. `pendingProviderRetry` has no attempt cap, waits `capacityBackoff` of the run's consecutive refusals in the capacity group of the latest one, and keeps the latest reset time that they report. `CapacityGroup` is a capacity group, `capacityGroupOf` returns an attempt's group with the caller's `CredentialHolderOf`, and `capacityGroupKey` identifies a group. `capacityRefusals` splits a run's consecutive refusals into the `streak` in the group of the latest one and those `elsewhere`. `awaitsProviderRetry` returns whether a running run's latest attempt ended with a capacity refusal. `capacityRefusal` returns the refusal that ended an attempt. `ProviderRetry.nextAttempt` accepts attempt 1, for a run that waits for its group before its first attempt, and `ProviderRetry.testedByAnotherRun` is true while another run's attempt tests the group.
  - `@usine/engine/engine`: `RunEngine.capacityWaits` lists the groups at capacity as `CapacityWait`, with the `CapacityGroup` of `@usine/core/attempt`. `CredentialHolders` is the port through which the engine reads each harness's credential holder on each worker; without a provider, each worker holds its own credentials. `RunEngine.retry` of a run that waits after a capacity refusal, or that waits for its group without an attempt, starts its next attempt.
  - `@usine/orchestrator/scheduler`: `stepExecutorLayer` provides the engine's `CredentialHolders` from the declared workers.
  - `@usine/orchestrator/operator`: `NeedView` includes `ProviderCapacityNeed`. A run's `providerRetry` is at the next try of its capacity group, also for a run that waits for the group without a refused attempt, and `canRetry` is true while the run waits.
- f898c14: A loop can declare the labels to change when CI passes, in `ci.on_green`. Each entry has an integer CEL `item` expression and `add` and `remove` label lists. The expression reads the trigger's `item` and `repo` and `pullRequest.number`, the pull request whose CI passed, so one loop can label the pull request and its issue:
  
  ```yaml
  ci:
    fix_loop: widgets/act-on-findings
    timeout_seconds: 1800
    on_green:
      - item: pullRequest.number
        add: [ready-for-review]
      - item: item.number
        remove: [agent-in-progress]
  ```
  
  usine applies these changes whether or not the agent ended with the `[usine:awaiting-ci]` handoff. When the handoff also names `on_green` changes, usine applies the handoff's first and then the loop's, and applies a change that repeats an earlier one only once. A CI fix inherits both. usine reads `on_green` from the loop's current configuration when CI settles. Loops stored without `on_green` load without it. When the loop declares labels, the generated CI handoff instructions tell the agent that the handoff's `on_green` can be empty.
  
  When CI passes on an open pull request, neither the handoff nor the loop names a label change, and the loop doesn't set `on_green`, the run no longer closes as succeeded. The attempt and run fail with `AgentFailure` in **Needs attention**, with a message that names the pull request, which has no completion labels. The same happens when an `on_green` item expression fails. The log line `CI passed; completion actions applied` states how many changes usine applied.
  
  A loop with a CI policy that applies no completion labels when CI passes must now add `on_green: []` to its `ci` settings. Without it, every green run of the loop on an open pull request whose handoff names no labels fails in **Needs attention**. With `on_green: []`, the run succeeds and usine applies only the handoff's label changes, if any.
  
  Breaking API changes:
  
  - `LoopFile.ci` is a `LoopCiPolicy`, which adds `onGreen` to the `CiPolicy` fields: `None` without the key, and `Some` with the declared changes. `loopCiPolicy(loop)` returns the `CiPolicy` that a trigger event records.
  - `CiResolution` has a `CiPassedWithoutLabels` variant.
  - `CiMonitor.applyLabelsAfterGreen` takes the loaded instance as its first argument and can fail with `CiLabelExpressionError`, which `POST /api/runs/{runId}/apply-ci-labels` returns with status 422.
- 59274dc: Breaking: a CI wait no longer takes an agent handoff, and a loop declares the labels to change when CI passes in `labels.on_green`, with no compatibility period. `on_green` has `add` and `remove` for the item that started the run and the same pair under `pull_request` for the pull request whose CI passed; `on_green: {}` changes no label. An issue or pull request loop with a `ci` policy must declare it, a loop without one can't, and a pull request loop can't set `pull_request`. `ci.on_green` is removed: a loop file with it fails validation with a message that names `labels.on_green`, and when the store opens, it quarantines a stored loop with it, or an issue or pull request loop with `ci` and no `labels.on_green`, while the other loops run. The `[usine:awaiting-ci]` handoff is removed: the generated task tells the agent to push to the pull request's branch and not to wait for CI, every wait starts from the pull request and head that usine harvests from the checkout, with the fix loop and timeout of the loop, and a report that still ends with the marker is ordinary text. The wait records the label changes of `on_green` when the attempt ends, and a CI fix inherits them. A wait that lacks the loop's changes, because the loop wasn't configured when the attempt ended or because an earlier version recorded the wait and read `ci.on_green` only when CI passed, applies its recorded changes when CI passes and fails the run in Needs attention with a `MissingLabelsFailure`, which names the loop and asks the operator to apply its labels, and which statistics don't count as a failed run or attempt; a merged pull request passes as before. A CI fix of such a wait inherits its recorded changes and the loop whose changes they lack, so green CI on the fix asks for that loop's labels too. **Apply CI labels** on such a wait applies the recorded changes, resolves the failure, and logs a warning that names the loop and the reason. On a pull request loop with a `ci` policy, an attempt that leaves the pull request's head at the trigger's `headRefOid` starts no wait: its report must name a declared outcome, even for one outcome, or the run fails in Needs attention with a message that says the attempt pushed no commit. A pull request loop with a `ci` policy can now declare outcomes, which apply only then; an outcome marker on an attempt that pushed a new head is ignored. An issue loop with a `ci` policy can't declare outcomes and fails with a schema error at `labels.outcomes`. Green CI on a wait that records the loop's changes passes even when they change no label. API changes: `@usine/core/ci` removes `AWAITING_CI_MARKER`, `handsOffCi`, and `ciHandoff`, drops `pullRequest` from `PullRequestNotFound` and `BranchNotAtHead`, keeps `HeadMismatch` and `PullRequestNotOpen` only so that stored results decode, and adds `greenLabelMutations`, `CiLoopLabels`, `CiMissingReason`, `CiMissingLoopLabels`, `missingLoopLabels`, `CiHandoff.loopLabels`, which a stored wait without it decodes as `unrecorded`, and `CiHandoff.missingLabelsOf`; `@usine/core/attempt/failure` adds `MissingLabelsFailure`; `@usine/core/loop` adds `LoopGreenLabels`; `harvestFacts` and the executor's `DurableCheckout.harvest` drop the handoff argument. `@usine/config` removes `LoopCiPolicy`, `LoopCiLabelMutation`, `loopCiPolicy`, `evaluateOnGreen`, and `onGreenEnvironmentFor`, so `LoopFile.ci` is a `CiPolicy`, and adds `LoopLabels.onGreen`, `retiredLoopKeys`, and `RETIRED_CI_ON_GREEN_MESSAGE`. `@usine/engine` adds the label writer’s `onGreen` method, which returns `None` only for a loop that isn't configured, `Submission.ciInheritedMissingLabels`, and the required `CiGreenLabels` argument of `RunStore.finishAttempt`. `@usine/orchestrator` adds `MissingLabelsFailureView`, removes `CiLabelExpressionError`, which `POST /api/runs/{runId}/apply-ci-labels` no longer returns, and drops the instance argument of `CiMonitor.applyLabelsAfterGreen`.
- e828b51: The new instance setting `settings.max_background_wait_minutes` limits how long a child that answers while its background tasks still run waits for that work to start a turn. The default is no limit: such a child waits for its background work and the turn it starts, however long they take. **Configuration > Settings** shows and edits the setting.
  
  Claude Code children apply the limit. When it passes and the child is still idle, the child returns its last answer as its report, and a warning names the limit and the background task IDs. Closing the child ends the Claude Code process, which stops its background tasks, and their results never reach the Attempt. The child's `SessionFinished` event sets `backgroundWaitLimitPassed`, and when the Attempt ends, even as a success, cleanup salvages its checkout as after a failure, so work that the child hasn't pushed is kept. Cleanup applies the limit that the Attempt started with. If that salvage doesn't push all the work, the checkout stays, and startup recovery salvages it again instead of removing it. A turn that starts within the limit runs to its own answer. If the operator holds or pauses the child when the limit passes, the child stays open without reporting idle. A Release of a held child then returns the answer, unless a turn started first. If the Claude process resumes in the meantime, the child reports the kept answer as idle, and a Release returns it. The limit runs in memory, so a child that was already waiting when usine restarted waits without one.
- dead029: A Claude Code child stops at its first request on usage credits. When a Claude subscription reaches its plan's usage limit and the account has usage credits turned on, Claude Code keeps working and bills the credits. A Claude Code child now stops at the first rate-limit report that says a request ran on usage credits, and the attempt ends with a capacity refusal: the run waits in its capacity group until the plan window resets, and **Needs attention** shows the reason. The report arrives after its request, so that request is already billed; other requests that Claude Code sent before usine closed the child can be billed too.
  
  The new instance setting `settings.allow_usage_credits`, `false` by default, lets Claude Code children keep working on usage credits instead. An attempt applies the value that it started with, and the supervisor keeps working on usage credits. **Configuration > Settings** shows and edits the setting.
- 7c8458b: A supervisor turn's request of a configuration write states what the configuration editor checks. A loop check names the draft's loop and its project, so a maintainer of that project can answer it, a conversation on that project can request it, and a standing grant can cover it. A loop write with a short identifier names the loop's project and stores the project-qualified identifier. A loop or project write whose project the turn can't read returns `The loop of the call was not found.` or `The project of the call was not found.` and stores no request. A loop write or check with a short name that names no single loop returns `Loop <name> is ambiguous. Use project/loop.` when the turn can read every loop that the name can name, and `The loop of the call was not found.` otherwise, and stores no request. A call whose body doesn't decode as the endpoint's returns `The arguments are invalid:`. In `@usine/orchestrator/operator`, `ConfigurationEditor.resolveWrite` resolves a configuration write's request, and fails with `CallRefusedError` for a role binding write or a revert. `entityRequirement` is no longer exported. `@usine/orchestrator/operator/http` exports `decodeCallRequest`, `isCallOperation`, `isWriteRequest`, and `callParameters`, which replaces `writeParameters`, and `permitsSomewhere` and `needsMoreThanRead`; `operatorPermissions` is derived from the operation declarations, with the same values. The error types of `Operator.pause`, `unpause`, `moveBoardItem`, and `runWorkerPreflight` include only the errors of the lookup that finds their target.
- 1195c25: A run whose agent's harness doesn't offer its model or reasoning effort fails after one attempt with `ConfigurationFailure`, which names the agent, the harness, and the model. The coordinator reads `UnknownModelError` and `UnsupportedEffortError` from a child as `ChildMisconfigured` instead of an infrastructure failure, so the engine no longer retries it, and a capacity group that the attempt tested stays at capacity for the next waiting run. OpenCode reports a missing gateway slot, an unreachable provider, or a model that it turned off as `PoolUnavailableError`, which stays an infrastructure failure. While the loop's newest run on an item has an unresolved configuration failure of the same agent definition, the loop opens no new run for the item, including for an event that the item queued during that run, and the board shows the item as `ConfigurationHeld` with that run; its card names the agent to edit and offers **Retry**. A sighting with a changed agent opens a run with the current agent, and a queued trigger match takes the loaded definition of its loop's agent at its recheck, also when GitHub can't be read. `POST /api/runs/:runId/retry-with-current-agent` and **Retry with current agent** retry a failed run with its task and the loaded definition of its agent. The run page offers it whenever the agent changed, and the board card offers it instead of **Retry** when the agent changed after a configuration failure, which the desk reports as `agentChangedSinceConfigurationFailure` on `RunFailed`. **Needs attention** names the agent and says that the fix is the agent or the harness on the worker.
- ef34505: A configuration save no longer pulls an SSH worker's attempt image. `Executor.preflight` takes an optional `PreflightImage`: `pull`, the default, pulls the image as before, and `defer` checks the image that the machine has, or with `docker manifest inspect` or `podman manifest inspect` that the registry has it. With `defer`, a machine without the image skips the checks that run the image, and the report gives the image as `missingImage` and the harnesses as deferred. The worker preflight of a save or reload, and the preflight of a worker whose connection a revision changes, use `defer`. When the machine lacks the image, the worker takes no attempt after the save until a `pull` preflight, which runs outside the save, pulls the image and checks the image's user ID, the shared caches, Podman's resource enforcement, and the harnesses. Startup, on-demand, and retried preflights still pull. A save doesn't wait for that `pull` preflight or for a retried preflight, but it waits for a startup or on-demand preflight that runs at the same time. A deferred preflight that checked a machine records its container limits and findings.
  
  A save that its client interrupts before the `store` step logs `Configuration save interrupted by the client; nothing was saved` at Info level, with the step that was running. `CurrentInstance.writes` and `GET /api/configuration/writes` list the saves that run now, each with the `save` ID that its client sent with the write, the revision it expects, and its step. The configuration form sends a `save` ID with each save, and when the save takes more than 3 seconds, the form shows the step of that save.
- aabb29f: A configuration save or reload logs `Configuration step finished` with the duration and outcome of each step, from waiting for a running save to applying the revision. The 10-second limit covers the whole coordinator brain check, and a check that doesn't finish in time refuses the save with `ValidationTimeoutError` (HTTP 503) and stores no revision. `usine config` commands that write a revision apply the same limit. `@usine/orchestrator/current-instance` exports `ValidationTimeoutError`, `coordinatorBrainTimeout`, and `checkCoordinatorBrains`, and `@usine/orchestrator/operator/http` exports `ValidationTimeoutRefusal`.
- 34f71e5: Conversation answers, run transcripts, and agent questions link what usine knows. A task on the project's board, written `#<number>` or `<owner>/<name>#<number>`, shows as a chip with the task's item mark, title, and status in the colors of the Tasks list, and opens the task page; the chip follows the board, so a task that closes or changes status updates without a reload. A number that no card has opens the issue or pull request on GitHub. A run on the board, written as its ID, shows its state mark and loop and opens the run page; another run ID opens its run page from a plain link. In a code span, a loop, agent, or worker name opens its configuration page, a repository label shows as its badge, and `<owner>/<name>/<path>:<line>` opens that line on GitHub at the commit that the supervisor turn read. A Markdown link to a path that a page of the app matches opens that page in the same tab; other relative links and unknown pages stay text. References in code blocks, tasks in a project the member can't read, and paths outside the turn's source stay text.
  
  `SupervisorMessage` and `Reply` in `@usine/core/conversation` have `sources`, a `TurnSource` with the `repository` and `revision` for each repository whose source the turn read; an answer stored earlier decodes with none. The orchestrator stores the source that each turn mounted on its answer, and the turn's context gives the supervisor the reference forms that the web UI links and the paths of its pages.
- 3f7aea9: The web UI has a supervisor inbox. The conversation icon in the page header opens it over any page and shows how many conversations have unread activity; **Conversations** in the sidebar opens it as a full page. The inbox lists the conversations the member can read by latest activity, with a preview of the last message, the last turn's state while it is queued, running, or failed, and a mark on unread ones, beside the open conversation. A new conversation takes a scope, the instance or a project the member can operate on, and a first message. A conversation shows each turn's text and tool calls while it runs, the answer as Markdown, and queued, failed, and canceled turns, with **Cancel turn** for members who can operate on the scope. A member who can read but not operate sees conversations without a prompt input, and the inbox shows the setup reason while the supervisor isn't ready.
  
  Markdown in the web UI shows an image as a link to its URL instead of loading it, and links only `http`, `https`, and `mailto` URLs.
  
  `GET /api/conversations` returns each conversation with its latest turn, the sequence and a one-line preview of its latest message, its latest activity time, and, for a member, whether it has unread activity, latest activity first. `POST /api/conversations/:conversation/read` moves the calling member's read marker, which never moves back. A failed turn or a message from someone else after the marker makes a conversation unread; the member's own messages don't.
- dd2a806: `@usine/core/conversation` models conversations with the supervisor: a conversation with a scope and an optional anchor, member and supervisor messages, and turns with the states `Queued`, `Running`, `Succeeded`, `Failed`, and `Canceled`. Each transition accepts only a turn in its legal source state. An anchor's kind and reference are opaque strings, and its key is the SHA-256 of both. A turn records the credential that posted its message, a device token or a browser session, and `turnGrants` gives a turn `read` on its scope only.
  
  `@usine/orchestrator/conversation/store` declares the `ConversationStore` port, with a memory adapter and a SQLite adapter on the runtime database. The SQLite adapter keeps its own `usine_conversation_migrations` ledger.
- d7e00bc: Configuration selects what coordinates an attempt. The `coordinator` setting in `usine.yaml` takes `session`, the default, where a Pi parent session coordinates the attempt, or `events`, where the event-driven coordinator applies rules to the attempt's lifecycle events with no parent session. An agent file's `coordinator` overrides the instance setting, and the scheduler resolves it when each attempt launches. Startup, reloads, and saved edits check the parent brain only of agents that resolve to `session`, so an instance whose agents all resolve to `events` starts without a Pi credential and quarantines no agent. Imports, reloads, and saved edits refuse `parent_model` or `parent_effort` in the same agent file or `settings` block as `coordinator: events`, with the field path in the problem. An agent file also accepts an optional `decision` with a `model` and an `effort` for its decision sessions, which run on the agent's own harness; no behavior reads it yet.
  
  `ParentKind` (`pi` or `none`) is now `CoordinatorKind` (`session` or `events`), and `RunSpec.parent` is now `RunSpec.coordinator`, which decodes as `session` for attempts stored without it. A fourth attempt journal migration rewrites a stored `RunSpec.parent` of `pi` or `none` as `session` or `events`. `Agent` adds the optional `coordinator` and `decision` (`DecisionBrain`), and `resolveCoordinator` returns the agent's kind, else the instance setting. `CheckoutRequest.coordinator` carries the resolved kind into the `RunSpec`. In the operator API, `SettingsView.coordinator`, `AgentFileView.coordinator`, and `AgentFileView.resolvedCoordinator` report the setting. The web configuration pages show the coordinator of the instance and of each agent and edit it in the settings and agent forms; an agent on `events` shows no parent model or effort.
- 292f47d: Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The conversation layers require `Digest` and `SecureRandom` from `effect/crypto` instead of `Crypto`.
  
  A schedule whose cron time falls in a DST spring-forward gap now fires that day at the same local time moved forward by the length of the gap, for example at 03:30+02:00 for `30 2 * * *` and at 03:15+02:00 for `15 2 * * *` in Europe/Warsaw on 2026-03-29. It used to report a `ScheduleCronFailure` for that day and skip it. Across a DST fall-back, a schedule still fires at both instants of a repeated local time. `ScheduleCronFailure` now reports a cron expression that matches no date, such as `0 0 30 2 *`.
- e8003db: Attempts can run without a Pi parent session. `RunSpec.parent` selects the coordinator: `pi`, the default and the value that stored attempts decode as, or `none`, which runs the attempt on the event-driven coordinator. `RunSpec.outcomeLabels` gives that coordinator the labels the engine verifies after a success: `RunSnapshot`, `StepExecution`, and `CheckoutRequest` carry the outcome labels saved with the Run's Event, and preparation copies them into the `RunSpec`. Configuration doesn't set `parent: none` yet, so every configured attempt still runs its Pi parent.
  
  The event-driven coordinator starts one child with the rendered task and turns the child's end into the attempt's outcome: a report completes it, a reserved marker fails it with its typed failure, a provider capacity refusal fails it with `ProviderCapacityFailure` and the time the usage limit resets, and a launch or transport failure fails it with `InfraFailure`. Each lifecycle event goes through the `WakeUp` seam, and `WakeUp.rules` applies the event's rule, so the coordinator needs no model credential. Its state lives in the attempt journal in the runtime database: an orchestrator restart resumes the open child, applies a decision recorded before its transition, reads a child's recorded outcome instead of starting another child, and replaces a child that couldn't resume once within the child-session budget. Its outbox sends envelopes that the transcript didn't acknowledge again. A cancel settles an attempt without an outcome before its child stops, so a restart doesn't resume it. It refuses operator input for now.
  
  `@usine/durable/live` routes each attempt to the runtime that started it and requires the runtime database's `SqlClient` for the attempt journal; the orchestrator's `runtimeLayer` and the exe.dev engine layer take the shared database layer. `AttemptJournal` adds `startDelegation`, `saveProgress`, `settleDelegation`, `settleOpen`, `recordResult`, and `recordUnsupervised`, and a second migration adds their columns. `@usine/durable/testing` exports `routedRuntimeLayer`, and its `layer` runs attempts through the router.
- 76bb0b9: When `usine up`, or a `usine config` command other than an `import` into an empty store, opens the configuration store, it logs `Configuration step finished` for the `read` step, and for the `parse` and `store` steps of an import into an empty store, with each step's `durationMillis` and `outcome`, as configuration saves do. A slow first start now shows which step took the time. `@usine/orchestrator/current-instance` exports `timedStep`, which runs an effect as such a step.
- 650d14a: An orchestrator upgraded before its gateway keeps attempts running. Preflight reads the gateway's provider report: while the gateway reports `anthropic` and `openai` instead of protocol IDs, attempts on its workers call `/anthropic` and `/openai/v1`, and the orchestrator logs a warning once for each worker. The coordinator and supervisor model route reads the same report when it opens, on each credential check, and every two minutes, and uses those prefixes too, as it does for a gateway without the report. After the gateway is upgraded, the next preflight switches attempts to `/anthropic-messages` and `/openai-responses/v1`, and the route switches at its next report read without an orchestrator restart.
  
  `PreflightReport.gatewayUpgrade` and `MachineCheck.gatewayUpgrade` say why a worker's gateway is older than the orchestrator: it serves only the provider prefixes, or it has no provider-credentials admin API. Needs attention shows each such worker as a `WorkerGatewayNeed`, **Gateway upgrade needed**, without blocking its attempts. `GatewayAdmin.providers` returns the reported providers with the path prefixes the gateway serves, and `GatewayAdmin.servesProviderCredentials` checks the provider-credentials route and logs a warning when the route answers with an error other than 404.
  
  When a gateway answers 404 for the provider-credentials route, Settings > Provider connections says that the gateway is older than the orchestrator and names the `@usine/gateway` version that the server depends on. The server logs a provider destination's error when it changes rather than on every poll.
  
  `@usine/core` exports `GATEWAY_LEGACY_PROVIDERS`, `gatewayLlmProtocolOf`, and `GatewayLlmProtocolFromName`, which read a gateway slot's provider name from before protocol slots as its protocol. A harness credential's `gatewayPath` must start with its protocol.
- c0621d1: Each operation that needs more than `read` now states in its declaration whether a standing grant can cover its calls, so an operation without that statement doesn't type-check. `isGrantable` moves from `@usine/core/permission-request` to `@usine/orchestrator/operator/http` and allows a grant only for an operation whose declaration states it grantable. `covers` leaves `@usine/core/permission-request`; the orchestrator's grant check also refuses a call that isn't grantable.
- cb70a0c: A loop can declare `labels` with the label changes that usine applies to the run's item: `on_start` when an attempt starts, before the agent runs, and `on_question` and `on_blocked` when an attempt ends with a question or a blocker. Each change has `add` and `remove` lists. usine applies `on_start` only once the attempt has started, so a run that waits for approval or a worker keeps its trigger label; if GitHub refuses it, the attempt fails with a retryable `InfraFailure` and the agent doesn't start. A refused change on a question or blocker keeps the outcome, and Needs attention names it. A schedule loop can't set `labels`, and an undeclared label logs a warning. The task of such a loop tells the agent that usine moves the item's labels. The loop page lists the changes, and the run page shows them apart from the agent's own changes. `@usine/core/loop` exports `LoopLabelChange` and `LoopLabelMoment`; `@usine/config/loop` exports `LoopLabels`, `labelChangeAt`, and `declaredLabelNames`; `@usine/engine/loop-labels` exports the loop label writer port that engine hosts provide and the loop label records store; the operator API adds `LoopLabelsView`, `LoopLabelsChangedView`, and `LabelChangeFailureView`.
- 53d8927: Breaking: a loop declares its successful ends as named outcomes in `labels.outcomes`, which replaces `outcome_labels` with no compatibility period. Each outcome has a kebab-case name, a required `when` text, and optional `add` and `remove` lists. The agent starts its final report with `[usine:outcome <name>]`, and usine applies the outcome's label changes, records the outcome on the attempt, and the run succeeds. usine appends one line per outcome to the task and leaves it out of the recorded prompt; a loop with one outcome needs no marker. A report without a marker or with an undeclared name, or an outcome label change that GitHub refuses, fails the run with an `AgentFailure` in Needs attention, where the operator picks an outcome to close the run as succeeded, also through `POST /api/runs/{runId}/pick-outcome`. A loop with a `ci` policy can't declare outcomes. A loop file with a non-empty `outcome_labels` fails validation with a message that names `labels.outcomes`, and a stored loop with it is quarantined while the other loops run; rewrite it with `labels.outcomes`. The empty `outcome_labels` that earlier versions exported and stored for every loop is ignored with a warning in a loop file and removed from a stored loop when the store opens. `@usine/core/loop` replaces `OutcomeLabels` with `OutcomeName`, `LoopOutcome`, `LoopOutcomes`, and `markedOutcome`; `StepResult` adds `outcome` and `RunState.Failed` adds `pickableOutcomes`. `@usine/engine` removes `@usine/engine/completion-check` and `Submission.outcomeLabels`, adds the label writer’s `outcomes` method, `RunEngine.pickOutcome`, `Submission.outcomeInstructions`, and `OutcomeLabelsRefusedError`, and drops the `outcome_labels_json` column. `@usine/config` removes `UndeclaredOutcomeLabelWarning`, and `@usine/executor` and `@usine/durable` drop the outcome labels of `CheckoutRequest`, `RunSpec`, and the coordinator context. The operator API removes `outcomeLabels` and `undeclaredOutcomeLabels` from `LoopFileView` and adds `LoopLabelsView.outcomes`, `RunView.pickableOutcomes`, `RunFailureNeed.outcomePick`, and the `outcome` of each succeeded or failed attempt.
- c8241d7: SSH worker preflight with a container runtime now checks that the SSH user can read the host kernel journal or ring buffer. A missing permission appears under **Preflight findings** on the worker's page, with the fix, and doesn't block attempts. `PreflightReport` and `MachineCheck` have a `findings` field, and the worker configuration and preflight views return `findings`.
  
  A container started again for a reason other than a memory kill now still records the processes the kernel killed before the start. The `dmesg` fallback filters `oom-kill:` lines on the worker instead of sending the whole ring buffer over SSH, the executor reads `dmesg` when a readable journal has no `oom-kill:` line instead of stopping at the journal's `-- No entries --` placeholder, a readable journal with no `oom-kill:` line no longer fails the read when `dmesg` is restricted, the executor logs which kernel log it read, and Podman's cgroupfs container cgroups (`libpod-<id>`) match. Out-of-memory records keep at most `MAX_KILLED_PROCESSES` (20) processes, and their kill count includes the rest; older records keep their first 20 processes.
  
  Attempt outcomes now name the killed-process list with its visible label, so screen readers announce it once. The **First time right** statistics hide the memory-kill line when the window has none.
- 3247872: Compare models per agent by task outcome. `GET /api/statistics` returns `agents`: for each agent that ran an attempt on a task done in the window, the harness and model of the agent's first attempt on each task, with the tasks merged, mixed tasks, tasks right the first time, median review rounds, median time from first attempt to merge, and median tokens and price per task with all loops summed. The agent page and the Statistics section show the comparison.
- bc20270: `Operator` and `OperatorObservation` from `@usine/orchestrator/operator` require `CurrentInstance` and read it once at the start of each call. Their members no longer take the loaded instance: `overview` and `desk` are effects, and `operator.detail(runId)` replaces `operator.detail(instance, runId)`. `OperatorObservation` adds `configuration`, the `OperatorConfiguration` view of the current instance, and `agents`, the names of its agents. `Operator.pause` and `Operator.unpause` accept a project-qualified loop name, or a short name while it is unique, and resolve it before the permission check. A missing or ambiguous name fails with `LoopNotFoundError`. `operatorObservationLayer` from `@usine/orchestrator/runtime` now requires `CurrentInstance`.
- 1b8a6ff: Operator reads return summaries by default, so that each fits in one MCP tool result. `GET /api/overview` and `GET /api/projects/:project` return each lane's card count without its cards, and leave out project runs and labels; `X-Usine-View: full` returns every card, run, and label. A task read returns the task's items, its lane, `runsTotal`, and its newest runs that fit 10 KB, without comments or commit ranges; `X-Usine-View: task` and `X-Usine-View: full` add them. Task runs are `RunSummaryView` in every representation, so a run's task prompt and result text are on run detail only. A page of lane cards or task runs ends before 20 KB of JSON.
  
  `GET /api/projects/:owner/:repository/items/:item`, the `item` tool, returns the body, comments, and reviews of an issue or pull request on the board as polling stored them, in pages.
  
  MCP tool results are cut at 24 KB, and errors at 10 KB, with a note that says how to read the rest.
  
  The supervisor's model relay forwards `POST /v1/messages/count_tokens` for the configured model through the gateway, and `GatewayModelRoute` has `countTokens`. `usine stop`, `usine restart`, and `usine status` read runs from the `shell` representation of the overview.
- 5698969: `Operator.setup(errorTag)` from `@usine/orchestrator/operator` provides the Operator while the GitHub App credentials are absent. It answers the reads and the attention dismissals, and returns the needs-setup overview with `errorTag`. Its other members fail with `BackendUnavailableError`, which `@usine/orchestrator/operator` now exports and which is part of `OperatorError`. `Operator.overview` returns `FactoryOverview`, either the ready or the needs-setup overview. Attention dismissals in setup mode require the `admin` permission, as they do in a running factory.
- 99a7c21: Each operator operation that needs `operate` or `admin` has one declaration in `@usine/orchestrator/operator`: its permission, and how its input gives its target and the scope that the permission is checked on. The Operator's write members check their permission through it. `Operator.resolveWrite(request)` replaces `Operator.callScope(target)`: it resolves a `WriteRequest` without running it and returns its target in words, scope, permission, and the request as resolved, or fails with `CallTargetNotFoundError` when the caller can't read the target. `CallScopeTarget` and `ResolvedCall` are removed. `@usine/orchestrator/operator/http` exports `decodeWriteRequest`, which decodes an operation's input from its path parameters and JSON body with the endpoint's schemas, and the request mappings that the server's handlers use. The error types of `Operator.pause`, `unpause`, `moveBoardItem`, and `runWorkerPreflight` include the errors of finding a write's target. A supervisor turn's call that needs more than `read` is now refused before a permission request is stored when its arguments don't decode as the operation's endpoint decodes them, such as a body with an unknown field or without a required one. The model reads `The arguments are invalid:` and the schema's message. Before, such a call was stored and failed when it ran.
- 2a76a52: Outcome label verification counts only the labels that an attempt's GitHub account added during that attempt, or that an earlier attempt of the same run added during that earlier attempt. Local, SSH, and Cloudflare workers write as the GitHub App's bot, which usine also uses for `on_green` labels, so a label added between two attempts no longer counts for the retry. A timeline of more than ten pages falls back to the current labels without a retry. Other responses that usine can't use, such as a body that fails partway through, are retried like transport failures. `GitHubItemHistory.appChanges` fails with the new `GitHubTimelineTooLongError` for a timeline of more than ten pages.
  
  `Attempt.workerKind` records the kind of the attempt's worker when it starts, and the check reads each attempt's GitHub account from it, so a later change to the worker's kind doesn't change the account. Older attempts have none and use their worker's configured kind. The SQLite store adds a nullable `worker_kind` column to `usine_attempts`. A `StepExecutor` lease (`WorkerLease`) has a required `kind`: the kind of the leased worker.
  
  `FailedAttemptView.report` is the final report that a failed attempt kept, set in run detail reads and null in run lists: the report that the completion check rejected, or the report that handed off to CI before CI failed, timed out, or ended incomplete. The run page and run drawer show it under **Final report**, after the failure.
- 360d371: `outcome_labels` entries use the GitHub label name rules and messages: a trimmed name of at most 50 characters. A loop file whose outcome labels differ only in letter case is rejected, because GitHub compares labels without case. A schedule loop that sets `outcome_labels` fails schema validation, because its runs have no item to label. An outcome label that `usine.yaml` doesn't declare under `labels` adds an `UndeclaredOutcomeLabelWarning` to `LoadedInstance.warnings` and logs `Loop outcome label is not a declared GitHub label` when the instance folder loads and each time `CurrentInstance` installs a configuration. The loop still loads. `logConfigWarnings` in `@usine/config/instance` logs these warnings.
  
  The SQLite configuration store rewrites stored loops that earlier versions accepted and these rules reject, so the stored configuration keeps loading. When it opens, it removes a schedule loop's outcome labels and each label that repeats an earlier one in a different letter case, records the change as one revision without an actor, and logs each loop. If the upgraded configuration is still invalid, the store leaves the stored loops unchanged and logs a warning with the problems. **Configuration > History** shows a stored agent or loop value that the current rules reject as YAML of its stored fields, through `formatRevisionEntity` in `@usine/config/folder-codec`, instead of failing to load the revision.
  
  `GitHubLabelName` and `canonicalLabelName` are exported from `@usine/core/label`; import them from there instead of `@usine/config/label`. `OutcomeLabels` in `@usine/core/loop`, and the `outcomeLabels` field of `Submission` in `@usine/engine`, now contain `GitHubLabelName` values.
  
  The loop detail page in **Configuration > Loops** lists a loop's outcome labels and warns about undeclared ones. `LoopFileView` in the operator API adds `outcomeLabels` and `undeclaredOutcomeLabels`. The loop form writes `outcome_labels` only when the loop sets at least one label.
- 2882f71: A CI wait no longer treats a partially created GitHub Actions run as green or as a failure for the fix loop. Before it applies completion labels or starts a fix, usine reads the latest run of each workflow on the recorded head. When a run concluded `failure` or `cancelled` with no failed job, such as a run whose jobs Actions never created, the wait ends in **Needs attention** as an infrastructure failure that names each run ID and link. usine applies no completion labels and starts no fix. A failed job or failed commit status on the head still starts the fix loop without waiting for other workflow runs, except a gate job that failed only because jobs it needs stayed queued. Before the CI deadline, CI that ran only in part keeps the wait pending while a check outside the concluded runs, such as a commit status, is still pending. If GitHub refuses the commit-status read, such as when the App lacks the optional **Commit statuses: read-only** permission, usine decides from the check runs alone. A job that fails while usine reads CI waits for the next poll. Otherwise, a workflow run that hasn't concluded keeps the wait pending, even after its last job finished and the checks read green, until the CI deadline. usine doesn't rerun workflows, so the App doesn't need **Actions: read and write**; rerun the named runs and apply the completion labels after the checks pass.
  
  `GitHubChecks.workflowRuns` from `@usine/github/checks` returns runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records and runs that haven't concluded as `RunningWorkflowRun` records. `GitHubChecks.unfinishedChecks` returns the check runs and commit statuses on a head that haven't completed as `UnfinishedCheck` records; when GitHub refuses the commit-status read, it returns the check runs alone, and `CiIncomplete` from `@usine/core/ci` is the CI resolution that settles the wait.
- 331a899: Workers accept `paused`. A paused worker takes no new attempts, and its running attempts finish; a run that reattaches an attempt already on the worker still takes a free slot there. The scheduler sends other runs to the next unpaused worker, so pausing the workers listed before a new worker sends attempts to it. Pausing or resuming applies on reload without a restart or a preflight. The worker page, the worker list, and the **Workers** line on **Overview** show a paused worker, and **Needs attention** lists it until it resumes. The worker form has a **Paused** option, and exports omit `paused: false`.
- d10d1b2: A declared label now belongs to one project. usine creates it in the repositories of that project only, two projects can declare the same name with different colors and descriptions, and a repository in no project gets no labels from usine. A maintainer of a project adds, changes, renames, and deletes its labels in the Flow view of the project's **Loops** page; the `/configuration/labels` pages are removed. A label is the configuration entity `label` named `project/label`, as in `usine config edit label widgets/ready-for-agent`, and an exported `usine.yaml` lists a project's labels under `labels` in the project, next to its `lanes`. Loop and lane warnings about undeclared labels read the labels of the loop's or lane's own project. On upgrade, usine copies each existing label into every project whose lanes or loops use it, and a label that no project uses into every project, in one revision that **History** shows. The labels of a stored version 1 configuration go into its new projects in the revision that converts its repositories, and an instance without repositories or projects loses its declarations. Stop the old server and back up `.usine/runtime.sqlite` before the new version opens the instance: the previous version can't read the database afterward, and a revision from before the move that changed a label can't be reverted. A `usine.yaml` with entries under the top-level `labels` key no longer imports: move each label into a project. usine still never edits or deletes a label on GitHub. In `@usine/config`, `UsineConfig.labels` moves to `Project.labels`, and the operator API's configuration view has `labels` in each project. `@usine/core/project` adds `qualifyingProject`, the project that qualifies a loop or label name.
- 2d9ee2e: A model provider is one catalog entry, and the gateway serves one slot for each. An entry gives the provider's ID, its slot at the gateway, its label, each wire protocol's upstream, routes, and key header, the credentials it accepts, the request headers that pass to the upstream, and the variable that replaces its upstreams. One key can serve several protocols: each path under the slot goes to the upstream of the protocol that serves it, with the key in that protocol's header. A provider with a static key needs only its entry. The Anthropic and OpenAI providers are entries with the slots `anthropic-messages` and `openai-responses`, and behave as before, subscription logins included.
  
  - `@usine/core/agent/provider`: `ModelProvider`, `ProviderProtocol`, `KeyHeader`, `ApiKeyCredential`, `SubscriptionCredential`, `ModelProviderCatalog`, the `ModelProviderId`, `GatewaySlot`, `WireProtocol`, `RoutePattern`, `HeaderName`, `GatewayVariable`, and `UpstreamBase` schemas, and `modelProviders`, the catalog of the `anthropic` and `openai` entries. `/worker` no longer exports `GatewayLlmProvider`, `GatewayLlmProtocol`, `GATEWAY_LEGACY_PROVIDERS`, `gatewayLlmProtocolOf`, or `GatewayLlmProtocolFromName`; `ModelProviderCatalog.find` and `slotFromName` read a slot or a provider ID.
  - `@usine/agents/harness`: `HarnessDescriptor.providers` lists the providers a harness can use, in the order it prefers them; `HarnessCredential` drops `provider`, `protocol`, `label`, `apiHost`, and `apiKeyBaseUrl`, and its `gatewayPath` becomes `slotPath`, the path under the slot. `HarnessCatalog.providers` lists each declared provider once, `gatewayProvider` returns the provider whose gateway credential a harness uses, and the catalog refuses a provider ID that two harnesses define differently. A pool route `gateway-api-key` or `gateway-subscription` needs a provider of the harness that accepts that kind of credential.
  - `@usine/gateway`: `GatewaySettings.catalog` holds the providers it serves, and `LlmProviders` holds an `LlmProvider` (an `ApiKey`, `AnthropicSubscriptionToken`, or `ChatGptLogin`, and an optional upstream) by slot; `AnthropicApiKey`, `OpenAiApiKey`, `AnthropicProvider`, and `OpenAiProvider` are removed. The gateway reads each provider's credential from the variables of its entry, reads a caller token from each protocol's key header, and refuses paths outside the entry's routes. `GET /v1/providers` also lists every slot it serves, with its routes, as `slots`. `provider-credentials.json` keeps its format.
  - `@usine/config`: `gateway.llm_providers` accepts the slots of the harness catalog's providers, and their IDs as before slots. `ProviderApiKeys` maps a catalog provider ID to a variable, so a provisioner's `api_keys` accepts any catalog provider and refuses an unknown one; stored `anthropic` and `openai` keys read as before.
  - `@usine/executor`: the gateway preflight refuses a gateway that doesn't serve a listed slot, or a route under it that the catalog declares, and asks to upgrade the gateway to the orchestrator's release; it reports a gateway that doesn't list its slots in `gatewayUpgrade`. `ProviderApiKeys` is a record by provider ID, and `provisionedApiKey` returns the key with its provider. `GatewayModelRoute.request` takes a slot and a path, and replaces `countTokens`. The supervisor relay forwards a model request to any route of a catalog provider.
  - `@usine/durable`: `GatewayModelTransport` takes a slot and, for requests, a path.
  - `@usine/orchestrator`: provisioner views replace `anthropicKeyEnv` and `openaiKeyEnv` with `apiKeys`, the variable of each provider's key by provider ID.
  - `@usine/server`: the operator API's provisioner views have `apiKeys`, and the worker page lists each provider's API key variable.
- 04ea8c3: A stored loop that the configuration store quarantines can be read and rewritten. `GET /api/configuration/entities/loop/<project>%2F<loop>`, `usine config edit loop`, and the editor in **Configuration > Loops** return its stored text as a loop file, with the failure that quarantines it in the new `quarantine` field of `ConfigurationEntityView`. A write to the loop is a change of the stored loop: the revision records the stored value as `before`, and the loop keeps its paused or running state instead of starting paused like a new loop. `QuarantinedLoop` is a union of `QuarantinedLoopFile`, a loop file that failed to load, and `QuarantinedStoredLoop`, a stored loop with its entity. `quarantinedStoredLoops` returns the stored ones, `storedEntities` returns the loaded entities with the quarantined stored loops, and `formatQuarantinedLoop` in `@usine/config/folder-codec` formats a stored loop without the rules that quarantined it. `usine config import` keeps a quarantined loop that the imported folder doesn't contain and logs that it kept it. **Configuration > Loops** lists a quarantined project loop by its loop name, `project/loop`.
- cfd02df: The `coordinator`, `parent_model`, and `parent_effort` keys are removed from agent files and from `settings` in `usine.yaml`. Every new attempt runs on the event-driven coordinator. An attempt that an earlier version started with a Pi parent session keeps that parent when an orchestrator restart reattaches it, and its transcript still shows its parent model.
  
  usine ignores the three keys when an imported agent file or `usine.yaml` still has them, and logs a warning that names them. When usine opens the configuration store, it removes them from the stored settings and agents in one revision with the message `Removed coordinator, parent_model, and parent_effort, which usine ignores`, so no agent is quarantined because of them. Reverting a revision reads the values of earlier revisions without these keys.
  
  Configuration saves, reloads, and startup no longer check a parent model, effort, or credential, so the `coordinator-brains` step and `ValidationTimeoutError` are removed. The configuration pages, the agent and settings forms, and the operator API's `AgentFileView` and `SettingsView` no longer show a coordinator, parent model, or parent effort.
  
  `Agent` drops `parentModel`, `parentEffort`, and `coordinator`, and `resolveParentModel`, `resolveParentEffort`, `resolveCoordinator`, and `DEFAULT_COORDINATOR` are removed. `AttemptContext`, `Submission`, `StepExecution`, and the run snapshot drop `parentModel`, and `CheckoutRequest` drops `parentModel`, `parentEffort`, and `coordinator`. `@usine/orchestrator` removes the `/parent-admission` and `/parent-models` subpaths, `checkCoordinatorBrains`, `coordinatorBrainTimeout`, `registerParentAdmission`, and `ValidationTimeoutRefusal`.
- 38a1f7e: A queued CI fix no longer opens when its recheck can't read the pull request because of a GitHub error or the five-second timeout. The fix stays queued, and the next reconcile rechecks it, so a GitHub outage right after a cycle reset can't admit a fix for a head that a newer push replaced. A queued trigger match still opens with its saved settings in that case.
  
  Unpausing a loop rechecks the queued CI fixes at once instead of at the next periodic reconcile, and the request doesn't wait for those rechecks. While a cycle-budget reset is pending, polling calls `RunEngine.admitCiFixes` instead of running a full engine reconcile, and a failure there logs a warning instead of failing the poll. That call admits every queue whose newest event is a CI fix, on every loop and repository, not only the fixes the reset replayed. When such a fix no longer matches, the item's next queued event is rechecked, and if it is a trigger match that still holds, its run opens. A reset whose repository is no longer configured is acknowledged on the next poll.
  
  Reconcile reads the admissible queues once per pass and admits each one, whatever the kind of its newest event. After a recheck mismatch, the next queued event is rechecked only while the item has no open run or suppression, so no GitHub read is spent on an event that can't be claimed. The reconcile summary logs at info only when it opened a run, started a fiber, or retried a stop.
  
  Breaking API changes:
  
  - `TriggerRecheck.Matches` carries `settings`, the Loop settings and task the run opens with, instead of a whole `submission`. The engine keeps only the setting keys from `settings`, so the event, item, revision, cycle generation, and CI evidence stay as recorded even when an adapter returns a whole submission. Adapters that keep the saved settings return `TriggerRecheck.Matches({ settings: savedSettings(submission) })`; `savedSettings`, which returns only the setting keys of its argument, and the `AdmissionSettings` type are exported from `@usine/engine/trigger-condition`.
  - `TriggerRecheck.Undetermined()` is a new result for a recheck that could not read the item. Adapters that matched on a failed read return it instead.
  - `RunStore` implementations must provide `admissibleQueue(loop, itemKey)`, which returns the item's queued events, newest first, or `None` while the item has an open run or a suppression. It replaces `RunStore.queuedOn`, which 0.7.0 added without listing it as a breaking change.
  - `RunEngine` implementations must provide `admitCiFixes`, which admits the queues whose newest event is a CI fix, as reconcile does, and returns the run IDs it opened. Those can include a trigger match opened after a CI fix mismatch.
- ec8e50b: A failed run in **Needs attention** says where its CI fix run stands: the fix run continues the work, finished it, handed it to another fix run, or failed too. A reopening or run-again of a fix event now counts as the source run's fix. When two fix runs opened at the same time, the one with the greater run ID is the newest.
  
  The fix run is no longer part of a failed run's attention revision, so a dismissed failure stays dismissed when its fix run opens or changes state. This changes the revision of every failed run once: failures dismissed before this upgrade appear in **Needs attention** again once, and dismissing them again keeps them dismissed.
  
  After a cycle budget reset that replays CI fixes, the web app shows a notice with the number of replayed fixes.
  
  A queued event stores its generated CI handoff instructions apart from its prompt, in a new `ci_instructions` column of `usine_trigger_events` that a migration adds. A recheck removes exactly the recorded instructions before it appends the current CI policy's, so a change to the instructions' wording no longer leaves two handoff instructions in the task. Events queued before this upgrade fall back to removing the instructions that their CI policy generates now.
  
  Breaking API changes:
  
  - `RunReader.ciFixRuns` returns a map from source run ID to `CiFixRun`, which holds the fix run's `runId` and `state`, instead of a map to the fix run ID.
  - `RunFailureNeed.fixRunId` is replaced by `fixRun`, a `CiFixRun` or null. Clients of `GET /api/overview` read `fixRun.runId` and `fixRun.state`.
  - `Submission` has a `ciInstructions` field, and `AdmissionSettings` includes it. A `TriggerCondition` that returns its own settings sets `ciInstructions` to the instructions that end its `task`, or `None`.
- 8b6a4b0: Run detail, the configuration, the desk, and pull request files fit in one MCP tool result by default. `GET /api/runs/:runId` returns the run's brief: its attempts with their outcomes and failures, the first 1,500 characters of its task prompt, result message, and newest report, and its duration and usage, without the event payload or the transcript. `X-Usine-View: full` returns the run detail with its transcript, and the transcript cursors of `GET /api/runs/:runId` need that header.
  
  `GET /api/runs/:runId/transcript`, the `runTranscript` tool, returns an attempt's transcript newest entry first, in pages that end before 20 KB of JSON and can end inside a long entry. `GET /api/runs/:runId/text/:part`, the `runText` tool, returns the task prompt, the result message, an attempt's report, or the event payload in pages.
  
  `GET /api/configuration` returns a summary of the configuration entities without prompts, personas, lanes, or preflight results, and `X-Usine-View: full` returns the configuration editor's view. `GET /api/desk` returns the running attempts, stalled items, and recent runs that fit 20 KB of JSON, and `omitted` counts the rest. A pull request files read returns the files from `offset` that fit 20 KB of JSON, with `total` and `nextOffset`, and cuts a single patch that is larger than a page. `X-Usine-View: full` returns every desk entry and every file. A page of configuration revisions ends before 20 KB of JSON.
- 1c8bcea: A trigger event now stores the name of the Board lane its item was in when the event was submitted, so a task's history keeps a run under the lane it was triggered from after the lane is renamed. The lane is the one that has a label of the item at that time: for a CI fix, a label of the pull request as the failed CI left it, and a run opened by **Run again** keeps the lane of the run it repeats. For an event recorded before this version, the task read still names the lane among the current lanes that has a label the event's item had. In `@usine/engine`, `Submission`, `RunSnapshot`, and `RunSummary` add `lane`, and `usine_trigger_events` adds the nullable `lane` column. In `@usine/orchestrator`, `triggerSubmission` takes the `lanes` of the repository's Board.
- c7bd772: SSH workers keep their disks from filling up with worker images. After each image pull, usine removes the other images of the attempt image's repository. It keeps the current image, the most recently built other image, and every image that a container uses. After a rollback, the retained image can be newer than the current image. Cleanup recognizes Docker Hub name aliases and tracks images replaced by mutable tags such as `latest`.
  
  Preflight and each new attempt, before its checkout starts, check the free disk space on the filesystem of the worker's `root` and on the container runtime's image storage. Below the threshold, the check fails with a `disk` capability error that states the free space and the threshold. **Needs attention** shows the error, and attempts wait until a preflight passes. The threshold defaults to 10 GiB; set `min_free_disk_gib` on the worker to change it, or to `0` to turn the check off. An attempt whose check fails before its checkout fails with an infrastructure failure, which usine retries.
  
  When one of usine's own commands on a worker, such as an image pull or a checkout, reports `ENOSPC` or `No space left on device` during preflight or preparation, usine reports the same `disk` error instead of the command's failure. A report from the attempt's agent keeps the outcome that the agent gave it.
- c7f39bc: A CI wait now tells a stalled or incomplete GitHub Actions run apart from red CI, and explains how to recover. At the CI deadline, usine reads the workflow runs on the recorded head even while the checks are pending. If GitHub Actions left a run `queued` or `in_progress`, the timeout message says that Actions didn't finish it and names the run with its ID and link. It tells you to push a commit or to rerun the run once GitHub allows it. A gate job that failed only because jobs it needs stayed queued is incomplete CI, not a failure: the wait ends in **Needs attention** as an infrastructure failure that names the run and the jobs that didn't finish, and it starts no fix. While that run is still going, the wait stays pending, because the queued jobs can still start. usine matches that job by its Actions job ID, so a failed job with the same name in another workflow run, or a failed commit status on the head, still starts the fix loop. A failed job from an earlier attempt of a rerun that is still going keeps the wait pending. When a run is still going or checks are still pending at the deadline, the message also lists the pending jobs with their running times. A run that ran only in part waits while another workflow run on the head is still going, so a later failure in that run still starts the fix loop. At the deadline, the message names every workflow run that didn't run or finish in full.
  
  A run whose CI wait ended this way offers **Apply CI labels** in **Needs attention**. After CI on the same head passes, with every workflow run concluded in full, the action applies the wait's completion labels and marks the failure resolved. While CI on the head hasn't passed, or after the pull request closed without a merge, it applies nothing and shows why. The operator API exposes it as `POST /api/runs/{runId}/apply-ci-labels`, which answers `409` with `CiNotPassedError` until CI passes. When GitHub refuses the workflow-run read, such as on a private repository without **Actions: read-only**, the check state decides alone, as it does during the wait.
  
  `RunState.Failed` from `@usine/core/run/state` keeps the wait's handoff as `unfinishedCi`, and `operatorActions` reports `canApplyCiLabels`. `GitHubChecks.workflowRuns` from `@usine/github/checks` reports the runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records in `failed`, and lists the jobs of each run's latest attempt as `WorkflowJob` records in `jobs`. `CheckFailureEvidence` now lists `checks` as `FailedCheck` records with their `ActionsJobRef`, and `GitHubChecks.failedStatuses` reads the failed commit statuses on a head. `CiMonitor.applyLabelsAfterGreen` applies the labels, and `RunView.canApplyCiLabels` and `RunFailureNeed.unfinishedCiAttemptId` from `@usine/orchestrator/operator` expose the action.
- 1b04776: Members can talk to the supervisor through the operator API. `POST /api/conversations` starts a conversation on the instance or a project, and `POST /api/conversations/:conversation/messages` queues a turn behind the conversation's earlier turns. A turn runs in the supervisor sandbox and is read-only: it has `read` on the conversation's scope within the current access of the token or session that posted the message, and it stores its session events as they arrive; `GET /api/conversations/:conversation/events?after=<sequence>` reads them. `POST /api/conversations/:conversation/turns/:turn/cancel` stops a turn and keeps its events. After a restart, a turn that was running is `failed` with the `Interrupted` failure, and queued turns run. `GET /api/conversations/status` reports `ready` or `setup-required`. Each change emits a `conversation` change notice. The conversation routes are not MCP tools, and a turn can't call them.
  
  `runSupervisorTurn` takes an `observe` callback that receives each session event as it arrives. A turn reads the source of the repositories in its scope that the member can read.
- 9b83e8f: With `settings.web_pages: essential`, the web UI shows the supervisor inbox, the **Conversations** entry and page, and `?conversation=` while `GET /api/conversations/status` returns `ready`, and switches without a reload when a `configuration` change notice follows a status change. While the supervisor isn't ready, it hides them with the existing conversations, requests no conversations, and `/conversations` shows **Supervisor not ready** with the status's reason and says that an instance admin sets it up at `/setup`. Under `essential`, a permission request offers **Allow once** and **Deny** only, since the page that revokes standing grants is hidden. Setup has an optional **Supervisor** section after **Provider connections** that saves `settings.supervisor` as a configuration revision before **Open usine**, starting from the first agent's brain that the supervisor can use; at `/setup` after setup, it shows the supervisor's status as an icon and a word, **Ready** or **Not ready** with the reason, and changes the supervisor. **Provider connections**, in setup and **Settings**, lists the providers in one panel with one line each: a connected provider shows a green check and the credential's kind, **API key** or **Subscription**, with a subscription's expiry and last refresh behind an info button, and its replace, API key, and disconnect actions are icon buttons with tooltips. The configured supervisor in setup is a row of the same kind, with a **Change supervisor** icon button, and the supervisor's keys in **Settings** sit in a panel. `GET /api/configuration/capabilities` returns `supervisorHarnesses`, the harnesses that saving `settings.supervisor` admits, which `@usine/config/instance` exports as `supervisorHarnesses()`, and the supervisor choices in setup and **Settings** list only those harnesses, by label.
- 338a541: The supervisor runs on an instance without a worker gateway. Its model requests then go through the orchestrator host, which adds the credential of the host's Claude Code or Codex login that local attempts and `usine login` already use, so the quickstart needs no other sign-in; no credential enters the supervisor's container. Without a host credential for the provider of the supervisor's harness, the supervisor's status is `setup-required` with the provider and the fix. The model relay carries the container's requests over the container runtime's exec channel instead of a bind-mounted socket, so the supervisor runs on Linux with Docker or Podman, on macOS with Docker Desktop, and on Windows through WSL2; native Windows isn't supported. The startup check sends a request through the relay from inside its container, so a host whose container can't reach the relay reports the cause instead of `ready`. The host route refuses a provider's redirect, and **Settings > Provider connections** shows the local Codex credential as the supervisor reads it. Pi opens its seat on `host-login`. A `configuration` change notice tells readers to read the status again when the startup check ends and after a local provider connection changes. `@usine/executor/supervisor` exports `ModelRoute`, `ModelRouteError`, `SupervisorRoute`, and `hostModelRoute`, and `GatewayModelError` is now `ModelRouteError`; `@usine/agents/harness` exports the host login locations and `hostCredential`; `@usine/gateway/llm` exports the gateway's request rules and `refreshChatGptTokens`.
- e9c05b3: On an instance with a local worker, the supervisor runs on the orchestrator host, as local attempts run: with the harness's own binary, login, and tools, such as the login that `claude auth login` sets, the local worker's login lock, and no container runtime or usine sign-in. Only instance admins can ask it there: for any other member, starting a conversation or posting returns `409` with `SupervisorNotReady` and the reason "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.", and the inbox shows that reason in place of the message box. Its status is `ready` when the harness passes the preflight that local attempts run, and otherwise names the preflight's reason. An instance without a local worker keeps the read-only supervisor sandbox, and every member who can post asks it as before. Startup logs `Chose where the supervisor runs` with the placement and the reason, `GET /api/conversations/status` returns `placement`, `tools`, and the caller's `refusal`, and setup, **Configuration > Settings**, and the new conversation pane describe the supervisor by its placement. A conversation whose earlier turns ran in the supervisor sandbox starts a new harness session on the host; its messages and events stay. For integrators, `SupervisorSandbox` is now `SupervisorPlacement`, `SandboxRequest` is `SeatRequest`, and `missingCredential` is `brainUnavailable`.
- 7bc55d5: A supervisor turn can ask to run operator operations that need more than `read`. The turn gets a tool for each of them, except members, tokens, provider logins, setup, and authentication. A call that a standing grant covers runs at once. Any other call runs nothing: usine stores a permission request with the operation, its arguments, its target, and its project, and the tool returns that the request waits for a member. A conversation on a project requests only operations in that project, and role binding writes and configuration reverts make no request.
  
  `POST /api/conversations/:conversation/requests/:request/answer` answers a request with `once`, `always`, or `deny`. An allowed call runs as the member who answered, with that member's access at that moment; `always` also stores a standing grant for the operation in the call's project, except for operator messages, edit-and-retry, run-again, and configuration writes. A grant applies only while its member's access permits the operation. `GET /api/conversations/:conversation` returns each request with its outcome, `GET /api/supervisor/grants` and `DELETE /api/supervisor/grants/:grant` list and revoke grants, and `GET /api/supervisor/actions` lists the calls that ran. When every request of a turn has an answer, usine queues the conversation's next turn with the outcomes.
- 4aebd77: The supervisor is a role of the harness contract. `@usine/agents/harness` exports `supervisor`, a role that runs on the orchestrator on a gateway credential route, lists only its usine tool set, keeps its conversation between turns, and takes interventions, and `admitSupervisor`, which requires `usine-tools`, `closed-tools`, `resume-session`, `steer`, `interrupt`, and `token-usage`. `@usine/agents/supervisor` exports `runSupervisorTurn`, which opens a supervisor session through `Harnesses` with a toolkit, or reopens the saved session for the conversation's next turn, and returns the answer, the saved session, and the session's cumulative usage across turns. A failed turn returns `SupervisorTurnError` with the usage that the session had spent. When a Claude Code process resumes a session, the first result's `modelUsage` minus its `model_usage_since_last_result` is the usage that Claude restored. usine counts that usage once and logs it at Info. This applies to a replacement process, to a process that the adapter resumes after its remote process stops, and to either one when the orchestrator reattaches it before its first result. `SessionTokensUpdated.processUsage` records `awaitsFirstResult` until then.
  
  `settings.supervisor: { harness, model, effort }` selects the supervisor's brain. Saving the configuration refuses a harness that can't serve the role and names what it lacks; Codex is refused, because it lists its own tools in every thread. An instance without the setting starts, and `SettingsView.supervisor` is null, which **Configuration > Settings** shows as not configured. The settings form edits the brain.
  
  The server builds the supervisor's operator toolkit from the operator tools that the MCP endpoint serves, filtered by the member's grants and operation ceiling, and answers each call through the operator API with the member's credential.
- c5be05b: The orchestrator can run supervisor turns in a read-only container on its host, with the instance's source to read, on Claude Code, Codex, and Pi. No interface opens a supervisor conversation yet.
  
  `RoleSpec.nativeTools` is `none`, `read`, or `all`. A role that keeps only `read` tools gets Claude Code's `Read`, `Grep`, and `Glob`, or Pi's `read`, `grep`, `find`, and `ls`. A harness that can't turn its own tools off keeps them all, and `AdmittedBrain.ownToolsKept` and `HarnessPresentation.ownTools` carry the descriptor's reason. The supervisor role keeps `read` tools, so it no longer requires `closed-tools`, and Codex serves it. On an exec shell host, Pi runs its read and search tools' file operations on that host, and its grep runs as a Node.js script there, with Pi's glob, pattern, and output limits.
  
  `@usine/agents/supervisor` exports the `SupervisorSandbox` port: `open` starts the sandbox of one turn and returns the seat that the turn runs on, with each `SupervisorSource` under the seat's directory, and `unavailable` says why sessions can't run. `@usine/executor/supervisor` provides it as one Podman or Docker container per turn, with no network, the sources and the session's directory read-only, and no instance file but the conversation's own directory. A relay forwards the harness's model requests to the orchestrator, which sends them through the instance's gateway model route with the instance's credential. The relay and the route drop every header in `CALLER_CREDENTIAL_HEADERS`, which `@usine/gateway/admin` now exports. The sandbox writes the harness's settings without following a symbolic link, and runs one turn of a conversation at a time. A container whose orchestrator stops ends itself, and the next start removes any that remain. `makeSupervisorSources` exports each repository's default branch head, without its history, for the sandbox to mount, and holds each tree until the turn ends. It removes a tree once the tree is no longer the head and no turn holds it.
  
  `@usine/orchestrator/parent-models` exports `instanceModelRoute`. The orchestrator provides the container sandbox, with the attempt image and the instance's gateway route. On a host without Podman or Docker, or an instance without a gateway, the instance starts, logs `The configured supervisor is unavailable on this orchestrator` with the reason, and `SettingsView.supervisor.unavailable` carries it. `SettingsView.supervisor.ownTools` says when the supervisor's harness keeps all its own tools. **Configuration > Settings** and the settings form show both.
- ce404bf: Supervisor turns run under the documented systemd unit, which sets `NoNewPrivileges=yes`, on a host with only Docker or Podman. The harness's home is now an in-memory filesystem of `supervisor_limits.conversation_size_mib` in each turn's container, and usine keeps each conversation's saved home on the orchestrator as an archive at `.usine/supervisor/homes/<sha256>.tar`. usine copies the archive into the container before the harness starts, and copies the home back when the turn ends, up to `conversation_size_mib`. A save that fails or exceeds the limit keeps the previous archive and fails the turn with the reason. Pi's session files on the orchestrator are checked against the same limit before and after each turn. Conversation storage no longer needs FUSE, `fuse2fs`, `fusermount`, `e2fsprogs`, `fallocate`, `/dev/fuse`, or `user_allow_other`.
  
  `conversation_size_mib` now defaults to 128. The home and `/tmp` count against `memory_mib`, and together they may use at most half of it; otherwise usine refuses turns and names the settings.
  
  Startup runs a check in the background: a container with a turn's limits and in-memory home, into which usine copies a small home and back out. **Configuration > Settings** and `GET /api/conversations/status` report the supervisor as ready only after the check passes, and give the reason while it runs or after it fails. Under `NoNewPrivileges`, rootless Podman is reported as unable to run, because it needs the setuid helpers `newuidmap` and `newgidmap`.
  
  Startup removes the ext4 conversation images of earlier `next` versions and every conversation directory they used, and logs one line for each. The next turn of such a conversation starts a new harness session.
- 4a83af0: On the task page, **Retry** after a pull request's base or head changed refreshes the task first and then loads the PR's current changes, instead of repeating the stale selection. When every recorded attempt on a pull request pushed no new commits, the **Changes** panel says so instead of reporting that no attempt commits were recorded. Task detail's `attemptChanges` now includes those attempts with a `base` equal to their `head`.
  
  When GitHub answers 404 for a file read because the GitHub App installation doesn't cover the repository, `GET /api/projects/:project/pull-requests/:repository/:item/files` returns `503` with `ProjectNotInstalledError` and says that the App lost access, instead of reporting an unavailable comparison or force push. `GitHubFiles.read` fails with `ProjectNotInstalledError` in that case.
  
  The server cache for pull request files holds up to 64 MiB of file paths and patch text and evicts the least recently read responses first, so responses over 512 KiB are cached too. Concurrent reads of one selection share their GitHub requests.
  
  `@usine/github/files` exports only `GitHubFiles`. Import `ChangedFile`, `FileChanges`, `FileChangesQuery`, `PullRequestFilesQuery`, `CommitRangeFilesQuery`, and `PullRequestFilesChangedError` from `@usine/github/file-changes`.
- a01a0fa: An issue or pull request trigger can declare the labels it starts on: `label` takes one label name or a list, of which the item must have at least one, and `without` takes a list of labels that the item must have none of. The trigger matches when both hold and its `if` condition is true, and `if` is optional when `label` is set. Labels compare without case sensitivity. A schedule trigger with `label` or `without`, a label in both lists, and a trigger with neither `label` nor `if` fail to load. Undeclared labels in either list warn like the labels in a condition. `IssueTrigger` and `PullRequestTrigger` in `@usine/config/trigger` have `label` and `without` fields and an optional `if`, `triggerCondition` and `triggerLabels` read them, and `triggerLabelMatch` compares an item's labels with both lists. `LoopFileView` returns `label` and `without`, and its `condition` is null for a trigger without `if`. The loop page shows both lists above the condition, and the loop form chooses them from the declared labels. An item whose labels can't be read for a trigger's lists is reported as a loop evaluation failure instead of matching. A skipped item's log line names the check that rejected it. Existing triggers work unchanged.
- bd49947: Add the `settings.web_pages` instance setting. With `essential`, the web UI shows every member only Overview without statistics, each project's board and Tasks list, task pages, and run pages; configuration, members, tokens, the supervisor inbox, and statistics are hidden, and their URLs show **Page not shown**. The overview and the Settings view of the operator API carry the value as `webPages`. The operator API and its permission checks are the same with either value.

### Patch Changes

- 7eb9be0: A repeated reset of an answered cycle budget ask now checks `operate` on the project of the ask's repository, so a project operator gets the empty list that an instance admin gets instead of an access error. `CycleBudgets.answeredAskRepository` in `@usine/engine/cycle-budget` returns the repository of an answered ask.
- ef7e38b: The web UI shows each harness's mark, in its vendor's colours, before its label: in the agents list and agent page, the harness choices of the agent form and **Settings**, the worker preflight rows, a run's attempt details, the loop page, the **Settings** supervisor value, and the statistics. **Provider connections** shows each provider's mark before its name. Tooltips, Needs attention titles, retry descriptions, the transcript's start notice, and the model chart name a harness by its label instead of its ID. `@usine/core/agent/mark` adds `BrandMark`, a mark's drawings for light and dark backgrounds; `ModelProvider` has an optional `mark`, harness descriptors and `HarnessPresentation` have a nullable `mark`, `GET /api/configuration/capabilities` returns it in `harnessDetails`, and provider connection reports return each provider's `mark`. The orchestrator fills in the mark of a provider that a gateway from before marks reports without one.
- bfa02ef: A CI handoff that names a closed or merged pull request now fails as an agent failure with the new `PullRequestNotOpen` reason. A CI wait whose pull request is merged or closed before CI passes now ends at once, with no completion labels and no fix; before, a pending wait stayed pending until its timeout. A merged pull request ends the wait as passed. A pull request closed without a merge cancels the run with the new cancel reason `PullRequestClosed`, through the new `CiPullRequestClosed` resolution, so it isn't an agent failure. If CI on a merged pull request's head is already green, the wait passes and applies its completion labels. `CheckSnapshot` reports the pull request's state as `pullRequestState`, and reads a null branch target as the pull request's head instead of failing to decode.
  
  Harvesting compares the pull request's head repository with its base repository by ID, so a renamed repository verifies. A verified handoff also keeps the other pull requests that GitHub's commit-to-pull-request index lists at its head. A detached checkout whose head is only on `refs/pull/<n>/head` reads those pull requests by number instead of waiting on the index. A candidate branch or pull request whose read fails no longer hides another candidate's open pull request. GitHub reads now retry invalid output, like failed reads.
  
  Two new reasons separate failures that were all reported as `GitHubReadFailed`: `GitReadFailed` for a failed `git` read of the checkout or origin, and `VerificationTimedOut` for reads that take longer than 10 seconds. Both remain retryable infrastructure failures. `GitHubReadFailed` keeps the read's error as `cause`.
- f600836: Codex usage prices a model request with more than 272K input tokens, cache reads and writes included, at OpenAI's long-context rates: twice the input and cache rates and 1.5 times the output rate. `SessionTokensUpdated` has a `longContext` breakdown for the tokens of those requests, which Codex sessions and completions report and which an orchestrator restart restores. `HarnessDescriptor.price` and `openAiPrice` take that breakdown, and a model's rates can have `longContext` rates. `CodexTokenUsage` selects the latest request's usage as `last`, and `codexTokenMeter` tallies it. The `UnknownModelError` message for a model that Codex lacks lists only the models that Codex shows, and the `Codex rejected an unknown model` log entry lists the hidden ones under `hidden`.
- 5c1ff0a: An `exe.dev` worker is refused with a message that names it and says that this version of usine doesn't run the kind. The configuration store refuses a commit that leaves an `exe.dev` worker in the configuration, and `usine up` refuses a stored one when it starts running attempts. Setup mode, which runs no attempts, still starts. Before, an instance whose workers were all `exe.dev` was told that the worker differed from the other workers. `@usine/config/factory` exports `exeDevWorkerRefusal`, the shared message. `@usine/config/configuration` exports `replay`, which applies stored revisions without this refusal. Replaying stored revisions, for a revert or when the running server applies a new revision, still accepts `exe.dev` workers.
- bab0b4f: A standing grant covers a supervisor turn's call only when the access of the member who posted the turn's message permits the call. Otherwise the call waits for a member's answer.
- f21fd97: `@usine/agents/http-dispatcher` exports `installHttpDispatcher`, which installs the process-wide HTTP dispatcher: HTTP/1.1, CONNECT proxy tunnels, five-minute body and header timeouts, and Pi's global `httpProxy` setting as the default for `HTTP_PROXY` and `HTTPS_PROXY`. `runtimeLayer` in `@usine/orchestrator/runtime` installs it before it builds anything else, so the server's requests use the same proxy and timeouts whether or not the Pi parent loads its models. `loadParentModels` and `harnessLayer` in `@usine/durable/live` no longer install it. A Pi settings file that can't be read or parsed is logged as a warning, and the install log records where each scheme's proxy comes from. When the dispatcher can't be installed, `usine up` names the proxy settings to check, including the lowercase `http_proxy` and `https_proxy`, which take precedence.
- 250f236: A paused loop now starts no attempt: a run that is queued for a worker, waiting for a retry, or approved while its loop is paused waits for the unpause, even when a worker slot frees, and an attempt that already runs finishes. A run of a paused loop leaves its capacity group when its turn comes, so runs of other loops in that group keep starting; an operator retry of a held run that waits for its provider starts its attempt at the unpause. An attempt that a restart interrupted fails before its run is held, and removing or renaming a paused loop resumes it, so its held runs start. `LoopControl.awaitUnpaused` in `@usine/engine/loop-control` waits until a loop is unpaused. The desk lists such a run's item as not moving because the loop is paused, the run page says **Held while the loop is paused**, and the loop's **Pause** and **Resume** controls say what they do to held runs.
- a38a607: The coordinator brain check of a configuration save, reload, or start checks the credential's login once per provider, however many agents, parent models, and efforts use that provider, and still names each refused agent. When Pi selects the parent model, it lists the available models once per check, not once per agent. The 10-second limit covers the whole check, and for `usine config` commands it also covers loading the parent models, so a slow load refuses the write with `ValidationTimeoutError` and stores no revision. `@usine/durable/parent` adds `sharedParentAnswers` and an optional `answers` argument to `resolveParent`.
- 589ad7b: `GitHubChecks.pendingDetails` takes a `historyDeadline` and returns a `PendingCheckReport` instead of an array of `PendingCheck` records. The report lists running jobs before queued ones and counts in `omitted` the pending checks after the first ten. When no check run is pending, it lists the head's pending legacy commit statuses. Duration history reads stop at the deadline or at the first rate limit and keep the durations already read, so a slow history read no longer discards the job list. The baseline for a job's previous duration now comes from the latest successful run of the same workflow and event.
  
  The CI timeout diagnostic now reads "has been running for 31 min; its last successful run took 6 min" instead of quoting GitHub's `in_progress` status, states when a running job has no recorded start time, and says how many pending checks it leaves out. When the diagnostic read fails, its warning log includes the failed GitHub operation and message.
- 186e8f6: A configuration save or reload that worker preflight refuses leaves each worker's recorded preflight as it was, as it leaves the running configuration. A worker's checks, and the state that the overview and the desk show, count only the harnesses of the running configuration's agents. An on-demand preflight drops the stored result of a harness that no saved agent uses.
- c60ec85: The Pi parent session is removed. Every attempt runs on the event-driven coordinator, and Pi remains a harness for children.
  
  - `@usine/durable` no longer depends on `@earendil-works/*` packages and drops the `./harness`, `./parent`, `./gateway`, and `./backup` exports. `layer` in `@usine/durable/live` provides `AttemptRuntime` from the coordinator with the SQLite attempt journal and takes no arguments. `layer` in `@usine/durable/testing` provides the coordinator on an in-memory attempt journal with stub children; `fauxParent`, `PARENT_MODEL`, `answer`, `delegate`, `ParentStep`, and `routedRuntimeLayer` are removed. `ParentReported` and `ParentFailed` are renamed `ReportRecorded` and `FailureRecorded`.
  - `@usine/core` removes `CoordinatorKind` and the `coordinator`, `parentModel`, and `parentEffort` fields of `RunSpec`. A stored `RunSpec` that has these keys still decodes. `Started.parentModel` and `Attempt.parentModel` stay for stored attempts; a new attempt has none.
  - `@usine/agents`: the `durable-coordination` capability and the `journaled` role persistence are removed, because no session runs inside the durable journal.
  - `@usine/engine` no longer writes a `Started` envelope's parent model to the attempt.
  - `usine up` no longer opens `.usine/durable.sqlite`, and `usine backup` and an upgrade rollback leave it unchanged. The file can be deleted. An open attempt that an earlier version started with a Pi parent isn't reattached: its checkout is salvaged, it fails as an infrastructure failure, and its run starts the next attempt on the coordinator.
  - The run page no longer shows **No parent session**. It still shows the parent model of an attempt that an earlier version started with one.
- 20936ea: The startup check of coordinator brains logs `Configuration step finished` with step `coordinator-brains`, its duration, and its outcome, as saves and reloads do.
- 33bab87: Require container seats for supervisor sessions and enforce configurable CPU, memory, process, temporary storage and persistent conversation limits. Conversation storage on Docker and Podman requires Linux FUSE and a preallocated ext4 filesystem. Make relay request and supervisor Codex frame limits configurable, bound Pi file reads, restrict model forwarding, and remove labeled containers at turn end, shutdown and startup before reopening a conversation.
- b5d2259: A supervisor turn that stops on an unexpected error shows **Failed** with "The supervisor stopped on an unexpected error. The orchestrator log has the cause.", and the conversation runs its next queued message. Such a turn used to show **Running** until the orchestrator restarted. The orchestrator logs the error line `Supervisor turn died`, whose `defect` and `message` fields name the error, and the `Conversation worker stopped` line has `error` and `message` fields and the full cause as text.
- 4faa2c7: A provisioned machine on a tailnet checks that it reaches the gateway up to three times, 13 seconds each, with 3 seconds between tries, before usine deletes the machine. A boxd machine reaches the gateway only through Tailscale's relays, so the first request after a join can time out while the relay path comes up.
  
  When a check fails during machine creation, the worker's preflight shows the failure until a machine creation succeeds. That success now restores the worker's earlier preflight result on **Workers** and in `/api/desk`, instead of leaving the worker `Failed` while attempts run on it.
- ab62a30: A configuration write whose coordinator brain check runs out of time answers HTTP 503 instead of 504, so the UI receives the `ValidationTimeoutError` refusal through Cloudflare Tunnel, which replaces an origin 504 with its own error page.
- Updated dependencies [7eb9be0]
- Updated dependencies [6b7ec62]
- Updated dependencies [c99ca54]
- Updated dependencies [4289b0b]
- Updated dependencies [2cc7a34]
- Updated dependencies [f8f311c]
- Updated dependencies [2b3ac6b]
- Updated dependencies [b580789]
- Updated dependencies [55c75fe]
- Updated dependencies [8a441c2]
- Updated dependencies [095438d]
- Updated dependencies [3719899]
- Updated dependencies [6aa5e72]
- Updated dependencies [539349e]
- Updated dependencies [ef7e38b]
- Updated dependencies [fe7ceaa]
- Updated dependencies [beaf1bf]
- Updated dependencies [2b38c6f]
- Updated dependencies [11c9212]
- Updated dependencies [d31f919]
- Updated dependencies [7626bb7]
- Updated dependencies [b6fd6b2]
- Updated dependencies [4ff30ae]
- Updated dependencies [039daa4]
- Updated dependencies [322d45e]
- Updated dependencies [f898c14]
- Updated dependencies [bfa02ef]
- Updated dependencies [c8ea557]
- Updated dependencies [589ad7b]
- Updated dependencies [59274dc]
- Updated dependencies [71ecb9e]
- Updated dependencies [e828b51]
- Updated dependencies [322d45e]
- Updated dependencies [dead029]
- Updated dependencies [8bcadee]
- Updated dependencies [b71cabb]
- Updated dependencies [f600836]
- Updated dependencies [f889e77]
- Updated dependencies [4c72a8e]
- Updated dependencies [650d14a]
- Updated dependencies [3fef8e2]
- Updated dependencies [4eec609]
- Updated dependencies [d6fb554]
- Updated dependencies [1195c25]
- Updated dependencies [ef34505]
- Updated dependencies [34f71e5]
- Updated dependencies [dd2a806]
- Updated dependencies [d7e00bc]
- Updated dependencies [64afcbb]
- Updated dependencies [6e55876]
- Updated dependencies [8e2003f]
- Updated dependencies [fd52df7]
- Updated dependencies [ae523e4]
- Updated dependencies [18ff7ca]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [e8003db]
- Updated dependencies [5c1ff0a]
- Updated dependencies [8b21328]
- Updated dependencies [650d14a]
- Updated dependencies [c0621d1]
- Updated dependencies [a651eed]
- Updated dependencies [eb83984]
- Updated dependencies [fa97db3]
- Updated dependencies [0d63891]
- Updated dependencies [f21fd97]
- Updated dependencies [b9ec633]
- Updated dependencies [cb70a0c]
- Updated dependencies [53d8927]
- Updated dependencies [250f236]
- Updated dependencies [c8241d7]
- Updated dependencies [93bb829]
- Updated dependencies [56d8fb0]
- Updated dependencies [3eccfe4]
- Updated dependencies [edf94cf]
- Updated dependencies [07b1f29]
- Updated dependencies [053494a]
- Updated dependencies [9a85543]
- Updated dependencies [3eccfe4]
- Updated dependencies [23e2eb8]
- Updated dependencies [d185132]
- Updated dependencies [08de94f]
- Updated dependencies [eb83984]
- Updated dependencies [1b8a6ff]
- Updated dependencies [91a77fb]
- Updated dependencies [2a76a52]
- Updated dependencies [360d371]
- Updated dependencies [b74919c]
- Updated dependencies [a38a607]
- Updated dependencies [2882f71]
- Updated dependencies [331a899]
- Updated dependencies [589ad7b]
- Updated dependencies [9c76424]
- Updated dependencies [b74919c]
- Updated dependencies [fa97db3]
- Updated dependencies [d10d1b2]
- Updated dependencies [eb83984]
- Updated dependencies [1634d92]
- Updated dependencies [2d9ee2e]
- Updated dependencies [e740eff]
- Updated dependencies [c8a33e0]
- Updated dependencies [04ea8c3]
- Updated dependencies [360d371]
- Updated dependencies [bc13744]
- Updated dependencies [6d484d1]
- Updated dependencies [cfd02df]
- Updated dependencies [c60ec85]
- Updated dependencies [38a1f7e]
- Updated dependencies [ec8e50b]
- Updated dependencies [eb83984]
- Updated dependencies [eb58cad]
- Updated dependencies [fa97db3]
- Updated dependencies [eb58cad]
- Updated dependencies [8b6a4b0]
- Updated dependencies [1c8bcea]
- Updated dependencies [b74919c]
- Updated dependencies [3cb4de1]
- Updated dependencies [8fa25bb]
- Updated dependencies [5ae7631]
- Updated dependencies [c7bd772]
- Updated dependencies [c7f39bc]
- Updated dependencies [324bfed]
- Updated dependencies [738c15c]
- Updated dependencies [eb60495]
- Updated dependencies [5ae7631]
- Updated dependencies [6a42cb3]
- Updated dependencies [1eddd3d]
- Updated dependencies [1b04776]
- Updated dependencies [9b83e8f]
- Updated dependencies [c7ac247]
- Updated dependencies [338a541]
- Updated dependencies [e9c05b3]
- Updated dependencies [7bc55d5]
- Updated dependencies [4aebd77]
- Updated dependencies [33bab87]
- Updated dependencies [c5be05b]
- Updated dependencies [ce404bf]
- Updated dependencies [4faa2c7]
- Updated dependencies [4a83af0]
- Updated dependencies [eb83984]
- Updated dependencies [a01a0fa]
- Updated dependencies [039daa4]
- Updated dependencies [b1b75bd]
- Updated dependencies [bd49947]
  - @usine/engine@0.8.0
  - @usine/durable@0.4.0
  - @usine/agents@0.8.0
  - @usine/core@0.8.0
  - @usine/config@0.7.0
  - @usine/executor@0.7.0
  - @usine/github@0.6.0
  - @usine/expression@0.7.0

## 0.6.0

### Minor Changes

- 6e60662: Brand Schema records and errors so TypeScript callers construct or decode validated values. Compose decoding with Effects and report invalid input through existing operation error channels. Keep formatting helpers pure and treat internal encoding failures as defects. Configuration and HTTP JSON formats remain unchanged.
- 153d3ea: Return run and attempt summaries from overview, board, and desk reads to reduce polling response sizes. Read run or task detail for prompts and result messages. Board and stalled-item Run again actions load the saved task on demand.
- 25728fa: Allow a boolean CEL condition to require approval per run. Save and display the
  approval decision, require approval when evaluation fails, and validate conditions
  in the loop editor and configuration API.
- a1c0d36: Add durable CI waits for developer and fix loops. Agents can end after pushing, freeing their worker slot while usine observes checks on the recorded head. Green applies recorded labels, red starts a budgeted fix loop with failure diagnostics, and silent checks time out into Needs attention. The run page and board link to the waiting PR's checks.
- d0900a3: Update web screens from server-sent change notices. Add conditional reads, scoped screen queries, optimistic board moves, and paginated, virtualized history.
- 13bdef9: Guide first-run setup through GitHub App creation, credential recovery, installation, and first-admin sign-in. Save App and OAuth secrets atomically with mode 0600, support existing credential files, and initialize empty instance configuration in the database.
- 9290433: Define harness metadata in one platform-free catalog. Configuration validates registered harness IDs, workers share credential and login requirements, and operator clients receive labels and resume commands through the capabilities API. Harness IDs are branded strings, and Codex pricing reads the descriptor’s bundled rates. Existing launch, authentication, and version policies are unchanged.
- 7e5bb5b: Record accepted CI fixes as neutral handoffs with links to the continuing run. Keep source runs out of failure statistics and Needs attention when a fix run continues the work. Task lists and board cards show the fix run's status. Unavailable fix loops, refused events, exhausted budgets, and CI timeouts still require attention.
  
  Preserve pending completion actions across CI fix runs and apply them with the final successful head’s actions.
- 4f87593: Add project roles and revisioned role bindings, enforce API permissions, and filter project data by access. Add token permission ceilings and controls for bindings and token scopes. Attribute local API writes and configuration CLI revisions to local admin. Existing members retain instance admin access through a one-time migration.
  
  Authorize run actions and cycle-budget resets against the repository’s current project, including after a repository moves. Refresh the configuration revision after writes and stale-revision failures so later writes use the current revision.
- 294ebdd: A queued CI fix takes approval, agent, models, permissions, CI policy, outcome labels, and `max_cycles` from its loop's current configuration when its run opens. Its prompt and failure evidence stay as recorded. Current settings also apply when a GitHub read error or recheck timeout permits admission. Approval expressions use the saved event payload. The generated CI handoff instructions follow the current CI policy.
  
  When a CI fix and a trigger match wait on the same loop and item, the newest event that passes its recheck opens the next run and supersedes older events. A CI fix that does not match is revoked on its own before the next candidate is rechecked. A trigger mismatch revokes the queued trigger matches together and preserves CI fixes for their own rechecks. A missing item revokes the whole queued group. Reconciliation no longer rechecks CI fixes queued behind a running attempt.
  
  The cycle budget reset response lists the CI fix events it replayed in `replayedCiFixEventIds`. A failed run in Needs attention links to the newest admitted CI fix run that has not been canceled or revoked.
  
  Breaking API changes:
  
  - `TriggerCondition.recheck` returns `TriggerRecheck.Matches({ submission })`, `TriggerRecheck.NoLongerMatches()`, or `TriggerRecheck.ItemGone()` instead of a string. Custom adapters must return the tagged result and include the submission for a match.
  - `RunReader` implementations must provide `ciFixRuns(sourceRunIds)`, which maps source run IDs to their newest admitted CI fix run IDs.
  - `CycleBudgets.reset` returns the replayed CI fix event IDs, or an empty list for a repeated answer.
  - `POST /api/cycle-budgets/reset` returns `{ replayedCiFixEventIds: string[] }` instead of `{ ok: true }`. Update clients to read the new response.
- 8cef39b: Apply SSH and Cloudflare connection changes without restarting. New attempts use the updated connection; open and retained attempts keep their original machine, container settings, gateway, and client through recovery and restart. Cancel provisioning retries when an SSH worker switches to a fixed destination. Persist per-attempt connection metadata using credential references in the Node orchestrator.
- 7c58461: Add opt-in machine reuse for Boat and Hetzner SSH workers with `provisioner.reuse: { attempts: 5, max_age: 2h }`. Reuse requires Docker, successful cleanup, gateway attachment revocation, and preflight before each assignment. Machines retire at the attempt or age limit and when their worker connection is removed.
  
  Show machine assignment counts and age on the overview and worker page, and persist daily machine-start counts for statistics.
- 69ba086: Collect typed JSON step outputs from attempt checkouts, preserve them across restarts, and store gzip bodies separately from run results. Run evidence includes output refs. Output collection enforces file-size, count, envelope, and pinned-commit limits, and excludes `.usine/` from commits and salvage.
- 81330c9: Show whole pull request and recorded attempt changes on task pages with collapsed file diffs, change counts, and CI and review state. Add a project-scoped files API and commit-based caching, with explicit reporting for missing and truncated GitHub patches.
  
  Keep recorded attempt changes available after failed or canceled CI waits, including when a later retry succeeds.
  
  Backfill older comparisons only when their producing attempt is identifiable, and let each attempt's completion replace an existing backfilled result.
  
  Classify generated files by path to avoid marking hand-written files whose patches mention generated-file markers.
- 0e34ec1: Add `outcome_labels` to require a GitHub verdict before an agent completion succeeds, with a fresh labels-only read and a visible failure when the verdict is missing. Retry failed verification reads twice; if verification remains unavailable, require operator attention without rerunning the agent.
- 50ab3dd: Run preflight on an idle worker from Configuration > Workers or `POST /api/workers/:worker/preflight`. Checks refresh the worker's stored results, scheduling availability, and Needs attention without a restart. Busy workers return a typed refusal.

### Patch Changes

- 6a1cf79: Run SSH attempt containers with memory-backed `/dev/shm` and `/tmp` storage. Configure their capacities per worker with `container.shm_size_mib` and `container.tmpfs_size_mib`; each defaults to 2048 MiB and is capped at the container memory limit.
- d0900a3: Keep runs on paginated cards out of Runs without a card. Refresh run details after configuration changes so agent definition warnings stay current.
- e0cedc8: Classify pending CI deadlines as infrastructure failures and report running jobs with elapsed times and previous successful durations when available. Bound diagnostic reads so a stalled request cannot prevent timeout settlement.
- 7e39460: Retry transient GitHub polling responses, including CI check and log reads, up to twice with jittered backoff and warning logs. Report GitHub request failures in Needs attention after three consecutive failed repository poll cycles, including deferred snapshots and CI observations for repositories removed from configuration, and clear them after a successful cycle. Preserve failure counts and existing alerts while open-issue checks or label requests are rate-limited. Retry warnings include the operation and error tag, with the response status for HTTP failures.
- 01467e3: Reduce overview responses with compact board run summaries and a bounded recent run list. Preserve all board cards, task totals, and Needs attention entries. Load complete board run history when its menu opens.
  
  Read polling metadata without prompts, results, or comments. Select current board runs with SQL windows and aggregate historical counts, timing, and loop states in storage.
- 8c079aa: Route coordinator model requests through the instance's first configured gateway with a caller token. The orchestrator host needs no provider login when a gateway is configured. Check coordinator gateway credentials at startup and keep usage in the API-key or ChatGPT plan pool. Expose the gateway model route for orchestrator-hosted runtimes.
- 8d28709: Expose operations without arguments as Effect values in engine, GitHub App, and attachment services. Run them with `yield* service.operation`. Backup operations require `FileSystem` and `Path` from the application's platform layer.
  
  Use schema-backed errors and schema predicates, preserve typed failures during selective recovery, and compose services in their owning scopes. Sandbox errors expose `sandbox` in TypeScript while preserving the JSON `name` field.
- e007d09: Use explicit finite number schemas for numeric fields and update the operator API schema. Apply Effect's safe rewrites for schema construction, decoding, and layer composition.
- dba9075: Support gateway credentials over Tailscale on long-lived SSH workers. Set `tailnet.gateway_address` with a gateway; preflight configures gateway access through passwordless sudo, and attempts use direct internet egress.
- 236290b: Report attempt image presence, image inspection and pull durations, and container startup timings on SSH workers. Warn when a provisioned machine's snapshot lacks the image. Show Preparing the attempt image while the machine runs preflight and prepares its shared caches.
- 12c3921: Check harness capabilities by role, credential route, and placement with one admission policy. Configuration and preflight refusals identify the missing requirement and adapter reason. Validate parent models, efforts, and credentials before accepting configuration imports, reloads, or saved edits. At startup, quarantine agents with refused parent brains and their loops in Needs attention while keeping the server available. Restore them after a corrected reload.
- 548e6b7: Register harness preflight and launch through `Harnesses` on `@usine/agents/harness/node`. Registration rejects incomplete descriptor/runtime pairs and duplicate IDs. Gateway, injected-key, and Cloudflare preflight use the registered runtime with their credential route. Refusal messages name the harness and its installation location, mention a login only for host-login probes, and retain sandbox-image guidance for Cloudflare. Successful binary probes log the installed version.
  
  Replace the three harness-specific backend tags with `ChildBackend`, and rename the single-harness layers to `claudeChildLayer`, `codexChildLayer`, and `piChildLayer`. Replace `ClaudeLoginLock` and `claudeLoginLockLayer` with `HostLoginLock` and `hostLoginLockLayer`; `withLock` takes the harness ID before the worker and machine. Share one lock layer between the executor and attempt runtime.
  
  `preflight` accepts a `ProbeTarget` and requires the injected `Harnesses` service. Build the registry once with the process spawner and shared `HostLoginLock`, then provide it to the executors and durable attempt runtime. Registration errors remain typed until the server reports a startup failure. It returns capability gaps as readiness reports and fails on transport errors or timeouts. Custom `HarnessProbe` wrappers forward the worker and machine context in their second argument.
- 82b55aa: Show a dismissed cycle-budget entry again when a later event is blocked on the same item, and display the most recently blocked loop. Preserve dismissals during repeated polling of the same blocked events and keep the ask's reset identity unchanged.
  
  Add `CycleBudgetBlock`, `CycleBudgetAsk.blocks`, `recordBlock`, and `blockedLoop` to record the latest refused event per loop. Older asks decode with an empty block list.
- d0900a3: Restore moves from paginated board lanes and automatic access after a role binding grant. Refresh task details when labels or merge conflicts change on any linked item.
- 1f12974: Apply webhook mode and URL changes and add Cloudflare workers without restarting the orchestrator. New Cloudflare workers resolve credentials and register a client before preflight; existing clients remain unchanged. A refused addition of a never-accepted worker releases its client, so a corrected revision can add the worker; an accepted worker keeps its client. Document why tracing and existing worker connection fields require a restart.
- 9786f67: An attempt whose CI pull request can't be verified now fails with the reason in its message. A handed-off head that differs from the checkout, a pull request that origin doesn't have or that comes from another repository, and a branch that isn't at the pushed head are agent failures. A GitHub read that still fails is a retryable infrastructure failure.
  
  The pull request read during harvesting retries twice, on the same schedule as the GitHub polling reads, and logs the branch's commit on origin against the pull request's head on GitHub.
  
  A loop with a CI policy whose agent ends without a handoff now verifies the open pull request of the checkout's branch on origin and uses branches on origin at HEAD for detached checkouts. When only pull request refs match, it uses GitHub's commit-to-pull-request index. An unchanged detached checkout from a branch or tag revision fails as an agent failure instead of waiting on an unrelated pull request.
  
  For a detached fixed-commit checkout, indexed pull requests from a fork now fail with `RepositoryMismatch`. When an origin branch matches the detached HEAD but has no open pull request, verification fails with `PullRequestNotFound` even if a matching pull request ref is also on origin. The commit index is queried only when no origin branch matches.
  
  A plain success whose GitHub or git verification read fails now records an `InfraFailure` instead of an `AgentFailure`. This includes persistent authorization failures such as HTTP 403, so the attempt can run up to three times. A local branch pushed under a different remote name fails with `BranchNotAtHead`; an explicit handoff verifies the pull request's source branch independently of the local branch name.
- f632c1b: Verify a loop's outcome labels from the run's label events on GitHub. An outcome label added during the run counts across retries even if another loop removed it before the attempt settled, and a label left from an earlier run doesn't count. usine checks the item's current labels only when it can't read the label events.
  
  Retry outcome label reads after timeouts, transport failures, server errors, and other failures except definite refusals or a missing item. Verify each completion once, skip the check when the run doesn't record the success, and keep a rejected report's message and facts on the failed attempt.
  
  `CompletionCheck` moves to `@usine/engine/completion-check` and becomes a required service with a `verify` method. Hosts that don't verify outcome labels provide `CompletionCheck.unverified`.
- 0abd5fa: Include the failed GitHub operation and up to 500 characters of decode detail in poll failure logs and Needs attention.
- f0f018d: Keep polling a repository when GitHub returns a server error for one item's snapshot: log a warning, commit the other items and the poll cursor, and fetch that item again in the next poll. A cycle budget reset now fetches only its item instead of polling the whole repository from scratch.
- 77ede43: Read harness credential environment variables and configuration files from descriptors, and manage SSH attempt homes per harness.
  
  Gateway credential slots and URL prefixes use `anthropic-messages` and `openai-responses`. Upgrade the gateway first, then the orchestrator, replacing `anthropic` and `openai` in `gateway.llm_providers`. For one release, the gateway accepts the previous URL prefixes as deprecated aliases so running attempts can finish. Preflight normalizes previous provider IDs and requires a gateway with credential reporting. Provisioner API-key names, Cloudflare provider records, and gateway credential environment-variable names stay the same.
- 1d5414f: Route a pull request with merge conflicts and no checks to the configured CI fix loop. The fix task includes conflict resolution instructions and inherits pending completion actions. Unknown mergeability keeps the CI wait pending.
- 4d60236: Record kernel task names and host PIDs for processes killed by attempt container memory limits. Show available process details and missing-detail counts below attempt outcomes, and report memory kills and repeated kills beside first-time-right statistics. Older records retain their kill counts with empty process lists.
  
  Serialize the repository check and build tasks to fit the worker memory limit, matching the existing test command. Document gate memory requirements and host kernel-log permissions.
- a7bd195: Add an exact browser origin allowlist with credentialed CORS and security headers on all server responses. Configure additional origins in `auth.origins` and restart; loopback browser origins now require an explicit entry unless they are the canonical server origin. Document public HTTPS deployment with Caddy, Cloudflare Tunnel, and Tailscale Serve.
- 45bb9cb: Keep worker slots free while an idle upgrade defers new attempts. Show the requested version on deferred runs and worker rows, and report prolonged waits in Needs attention. Cancel a pending upgrade from Settings or with `DELETE /api/upgrade` to resume attempts without restarting.
- d950835: Add a public `/api/ready` endpoint that returns HTTP 503 during startup recovery and HTTP 200 afterwards. Managed upgrades require both the expected version and readiness before recording success, so a startup failure restores the previous package and both databases. Rollback supports releases that predate the readiness endpoint.
- d5fb58b: Replay blocked CI fix events after a cycle-budget reset without requiring a trigger label. Recheck the recorded PR head before admission and preserve failure diagnostics and completion actions across restarts. Keep paused fixes queued until their loop resumes.
- d0900a3: Refresh open run views during machine preparation and quota backoff for project readers. Machine creation takes the run’s ID and loop so its notices use the project scope. Keep idle boards cached when GitHub polls return unchanged items.
- 1948b10: Record the resolved billing pool on parent and child sessions and preserve parent billing across restarts. API-key sessions record their endpoint's provider name when available. Usage reads the recorded pool, with compatibility for older transcripts.
- 6e9df5c: Keep dismissed pool usage warnings hidden within the 80%, 90%, 95%, and 100% usage bands while displaying the current percentage. Warnings appear again when usage enters another band or the reset time changes.
- 8412ddc: Use Effect services for platform operations and deterministic service keys. Report worker JSON encoding failures as defects and preserve synchronous formatting and validation boundaries. Gateway composition supplies Crypto for auth-file names. Check all configured Effect diagnostics directly with the patched compiler.
- 702692b: Refresh older open pull request payloads once to record comparison bases. Omit attempts without new commits, show checks and review decisions only for whole-PR comparisons, and keep file names readable on phones.
  
  Use `scope` for the file-selection query parameter. Return specific 404 errors for unavailable comparisons and 409 errors for stale PR selections. Bound cached file responses to 512 KiB per entry and 64 MiB of serialized payloads, document the conservative 300-file comparison limit, and export file-change models separately from the GitHub service.
- d0900a3: Publish web change notices after committed writes. Idle connections send heartbeats without rebuilding overview, desk, or configuration projections. Filter live notices and bounded replay by project access.
  
  Refresh open statistics at UTC midnight as rolling windows advance.
- Updated dependencies [6a1cf79]
- Updated dependencies [1ae89b1]
- Updated dependencies [edc1f40]
- Updated dependencies [e0cedc8]
- Updated dependencies [6e60662]
- Updated dependencies [7e39460]
- Updated dependencies [47c0f07]
- Updated dependencies [df0bd8f]
- Updated dependencies [b70b5fe]
- Updated dependencies [09417f7]
- Updated dependencies [b7ff637]
- Updated dependencies [853527d]
- Updated dependencies [10822d3]
- Updated dependencies [1674238]
- Updated dependencies [3e822f6]
- Updated dependencies [92f21ce]
- Updated dependencies [01467e3]
- Updated dependencies [25728fa]
- Updated dependencies [8c079aa]
- Updated dependencies [389f35e]
- Updated dependencies [a1c0d36]
- Updated dependencies [8d28709]
- Updated dependencies [e007d09]
- Updated dependencies [c396562]
- Updated dependencies [10154eb]
- Updated dependencies [dba9075]
- Updated dependencies [236290b]
- Updated dependencies [5d1254b]
- Updated dependencies [13bdef9]
- Updated dependencies [dbf14bb]
- Updated dependencies [9290433]
- Updated dependencies [12c3921]
- Updated dependencies [548e6b7]
- Updated dependencies [1c981c9]
- Updated dependencies [2482038]
- Updated dependencies [82b55aa]
- Updated dependencies [1f12974]
- Updated dependencies [9786f67]
- Updated dependencies [7e5bb5b]
- Updated dependencies [9d7dfb0]
- Updated dependencies [02860bd]
- Updated dependencies [35f68ef]
- Updated dependencies [f632c1b]
- Updated dependencies [9132a5b]
- Updated dependencies [d740598]
- Updated dependencies [fc15261]
- Updated dependencies [3229601]
- Updated dependencies [f0f018d]
- Updated dependencies [81330c9]
- Updated dependencies [bb96f16]
- Updated dependencies [4f87593]
- Updated dependencies [77ede43]
- Updated dependencies [6316707]
- Updated dependencies [973b47b]
- Updated dependencies [5796627]
- Updated dependencies [1d5414f]
- Updated dependencies [89ae7ee]
- Updated dependencies [4d60236]
- Updated dependencies [a7bd195]
- Updated dependencies [9476883]
- Updated dependencies [a1032fd]
- Updated dependencies [d0900a3]
- Updated dependencies [6e725ad]
- Updated dependencies [87aeb52]
- Updated dependencies [45bb9cb]
- Updated dependencies [b6a858e]
- Updated dependencies [0e34ec1]
- Updated dependencies [d5fb58b]
- Updated dependencies [294ebdd]
- Updated dependencies [10154eb]
- Updated dependencies [10154eb]
- Updated dependencies [d0900a3]
- Updated dependencies [10154eb]
- Updated dependencies [10154eb]
- Updated dependencies [ba8c2a5]
- Updated dependencies [8cef39b]
- Updated dependencies [4d5036a]
- Updated dependencies [a2c28c1]
- Updated dependencies [7c58461]
- Updated dependencies [03d2f48]
- Updated dependencies [d0900a3]
- Updated dependencies [acbf702]
- Updated dependencies [1948b10]
- Updated dependencies [9cf0b5e]
- Updated dependencies [9e30c8c]
- Updated dependencies [de42ea4]
- Updated dependencies [e3cddea]
- Updated dependencies [ef5aa4d]
- Updated dependencies [69ba086]
- Updated dependencies [8412ddc]
- Updated dependencies [702692b]
- Updated dependencies [d0900a3]
- Updated dependencies [81330c9]
- Updated dependencies [fbd379a]
- Updated dependencies [fc18d3f]
- Updated dependencies [0e34ec1]
- Updated dependencies [765be2e]
- Updated dependencies [d0900a3]
  - @usine/core@0.7.0
  - @usine/config@0.6.0
  - @usine/executor@0.6.0
  - @usine/github@0.5.0
  - @usine/engine@0.7.0
  - @usine/expression@0.6.0
  - @usine/agents@0.7.0
  - @usine/durable@0.3.0

## 0.5.0

### Minor Changes

- d1fd769: Run Boat workers with gateway-held Claude and ChatGPT subscriptions over Tailscale. Add saved snapshot validation, per-sandbox ephemeral auth keys, gateway name resolution, and tailnet cleanup. Configure a prepared snapshot and Tailscale OAuth environment variables to use a Boat gateway without LLM API keys.
- 21813b5: Add configuration editing, creation, deletion, revision history, export-format diffs, and reverts to the web UI. Preserve drafts on validation errors and revision conflicts. Include declared labels in the configuration view and remove the obsolete configuration reload endpoint.
- 8cb790a: Show cloud quota refusals in Needs attention with recovery steps and explain affected runs on board cards and run pages. Retain quota warnings through retries and clear them after machine creation succeeds.
- fdecd7e: Add schema validation for configuration form drafts and API endpoints for supported harnesses, efforts, installation repositories, and live repository labels.
- 88eac4f: Add operator API endpoints to read configuration revisions, edit and delete entities, and revert changes. Reject stale writes and report validation problems by entity and field. Check runtime compatibility before saving API changes, apply accepted revisions live, and start newly created loops paused.
- 9e14070: Store authored configuration in the runtime database with atomic revisions, validation, and live updates. Import the instance folder once, and add `usine config export`, `import`, `edit`, and `log` for running and stopped instances. Reject stale edits and invalid imports without saving a revision.
  
  Share the runtime database connection between the engine and configuration store.
- 59d6496: Add loop forms with live CEL diagnostics, payload completion, registry selectors, and prompt previews. Preview stored matches before saving or resuming a loop. Expose read-only check and preview endpoints, and preserve expression positions in validation errors.
- 6d7f66f: Require a member session or instance token for operator API requests, including requests from loopback. Add GitHub browser and device sign-in, one-time setup links, local admin tokens, member management, token revocation, and browser CSRF checks. Attribute operator actions and configuration revisions to the signed-in member. Convert stored GitHub ask approvals to the UI channel while preserving their approvers.
  
  Existing instances must configure GitHub App user authorization to use GitHub sign-in. Run `usine sign-in-link` on the instance machine for access before those settings are configured.
  
  Keep the version health endpoint public so existing upgrade helpers can verify the first release with member authentication.
- 79174da: Order waiting runs with integer CEL priority expressions over item labels and other stream fields. Priorities default to zero and sort highest first, followed by lane rank and event arrival. Failed evaluations log a warning and use zero. Overview and wait and lease logs show the evaluated value; loop checks and previews validate and evaluate expressions.
  
  Scheduler layers now require `ExpressionEngine`.
  
  Queue positions now include priority and lane together. Loop preview items and Overview’s queued-run responses include the evaluated priority.
- 7bf348a: Add projects with ordered repository membership, shared lanes, and project-owned loops. Scope trigger execution to each project and expose projects through configuration and operator APIs.
  
  Migrate existing configuration and runtime loop references together, preserving runs, pauses, suppression, cycle budgets, and attention acknowledgements. Export version 2 project folders, accept legacy imports, and keep unique short loop names and single-repository editors working.
- d903ac6: Add Dismiss and Undo to Needs attention. Dismissals persist with the operator and time, exclude matching entries from attention counts and badges, and show under Dismissed on the overview. Changed entries appear again. Dismissing preserves run actions and cycle budgets.
- f54b3bd: Show Needs attention warnings when a pool's latest reported rate window reaches 80% and has a future reset. Include the recorded login, percentage, and reset time, with Dismiss and Undo. Clear warnings when a newer report recovers or the window resets, independently of scheduling.
  
  Expose the latest stored snapshot per pool through `RunReader.latestPoolRateLimits()`, with a partial index on the existing transcript table.
- 0f4d653: Report an HTTP 403 on the executor's salvage push as a `GitHubPushFailure` with the repository, refused ref, GitHub's stderr message, and the single-repository installation token scope. The run page and Needs attention show the failure while the checkout remains available for salvage recovery. The failure does not retry the attempt automatically, and a later successful salvage preserves its failure history.
  
  `SalvageRetained.pushFailure` records the typed failure. Older salvage records decode this field as `None`. Canceled attempts remain canceled, and questions and blockers retain item suppression.
- 4f37e20: Add npm channel checks and browser upgrades for global server installations managed by systemd. Automatic upgrades wait for running attempts to finish; a separate helper restores the previous package version if the new operator API fails to start. Configure the channel and mode with `usine config edit settings instance` and install the helper service from the server guide.
- e59f7b8: Support endpoint webhook delivery with HMAC-SHA256 verification and startup configuration of the GitHub App hook URL. Refresh registered repositories through existing hints, show the running mode and last hint in Settings, and warn after ten minutes without a verified delivery. Endpoint mode requires an active App webhook and `USINE_GITHUB_WEBHOOK_SECRET` in the instance environment.
- 460d50b: Retry temporary model provider capacity refusals automatically, with a delay and the existing three-attempt cap. Retries resume from salvaged work; the run page shows the provider message and the next attempt time. The retry deadline survives orchestrator restarts and cancellation stops the wait.
  
  Add typed capacity failures, child reports, and provider retry starts. Codex and Claude use structured overload codes where available, while message-only errors recognize capacity refusals, HTTP 529, and HTTP 503 with a retry hint. Other task failures retain their existing behavior.
- 5e4644e: Add webhook deliveries mode to refresh managed repositories about every 10 seconds using GitHub App delivery summaries. Persist the delivery cursor across restarts, preserve the normal polling cadence, and show the last received hint in Settings.

### Patch Changes

- fd4123b: Fix Boat gateway preflight by using Node's HTTP client for SSH workers. Gateway probes now preserve the `Host` header when connecting to a tailnet address.
- 52d1734: Include the same diagnostic message in board move rejection logs and HTTP responses for missing projects, items, or lanes and read-only lanes.
- 4739c13: Document public exports, service operations, and operator view fields, including units, defaults, failure conditions, and configuration revision behavior.
- 4144c5f: Preserve GitHub's 64-bit webhook delivery IDs when decoding summaries, filtering newer deliveries, and saving cursors. `WebhookDeliveryId` now accepts decimal strings instead of numbers; compare IDs with `BigInt`. Existing numeric cursors reset once and subsequent polls store exact strings.
- 129d669: Start with healthy workers when another worker fails preflight. Exclude failed workers from scheduling, show their messages in Needs attention, and retry with backoff until they recover. Worker preflight includes address and credential initialization. Startup still fails if every worker fails, and live reload still refuses revisions whose preflight fails.
- 78b1a94: Keep items with open runs visible on the board beyond the 500-item history window. Task detail and board moves use the same expanded selection, preserving linked-task grouping and bounded historical reads.
- 9ea42f2: Block new attempts across all loops on an item before requesting a parent stop. Keep the block until the stop succeeds, recheck it after a worker slot becomes available, and show stops from other loops in the overview and run detail.
- a22dc8e: Create provisioned machines after persisting their attempt, with the attempt label present in the creation request. Retry provider failures within the same attempt and release its machine on cancellation. `WorkerMachines.create` now requires the attempt ID; the separate `assign` operation is removed.
  
  Resume worker reservations when creation backoff expires, even if the attempt that started the pause was canceled.
- a22dc8e: Configure provisioner SSH waits, creation backoff bounds, and machine check intervals through `provisioner.timings`, in seconds. Defaults preserve the existing wait and backoff durations, with machine checks every 24 hours.
- e13fcb6: Prune attention acknowledgements when overview entries disappear or change revision. Preserve current dismissals and Undo while removing obsolete records for repeated schedule failures and changing worker attempt counts.
- 794dd6e: Publish the operator HTTP API as an OpenAPI 3.1 document at the public `/api/openapi.json` endpoint. Add route descriptions, authentication requirements, and a generated HTTP reference to the documentation site.
- 56d4c04: Wait for all usine dependencies to resolve on npm before offering or starting a server upgrade. Retry registry propagation errors during installation, and record the rollback failure stage so automatic mode can retry install failures while continuing to skip health-check failures.
- 52c76fa: Show workers with three consecutive unanswered probes in Needs attention, with the last answer time and links to affected runs. Keep worker status visible beyond recent transcript pages, clear recovered workers even after an orchestrator restart, and recheck memory on slot reductions during reload.
  
  Distinguish a worker's first confirmed answer from outage recovery in the transcript and its checkpoints.
- f24b4a3: Preserve attention dismissals during startup until polling and schedule triggers each report a cycle. Overview refreshes then resume pruning obsolete dismissals.
- 34eae4d: Calculate worker utilization from slot counts in configuration revisions. Clarify that every second successful run of a loop on one item, including a rebase loop, counts against first time right.
- e57d084: Show item numbers, titles, and links on approval needs when their items are outside the board's item window.
- 8e49188: Show exe.dev attempts' GitHub label changes, comments, and reviews in the run reader. Match each attempt against its worker's bot identity and preserve operator board moves under the instance App.
  
  Recompute cached attribution when the configured worker identities change, including workers used by overlapping attempts.
  
  `GitHubItemHistory.appChanges` now requires the writer's `BotLogin` as its fourth argument, and `Operator.githubChanges` takes the current instance before the run ID. Removed workers have unknown writers, so the reader logs and omits their agent changes. exe.dev VMs share an integration bot; another VM's writes in the same attempt window can be attributed to the attempt.
- Updated dependencies [8cb790a]
- Updated dependencies [d1fd769]
- Updated dependencies [0536c26]
- Updated dependencies [a7692ae]
- Updated dependencies [fdecd7e]
- Updated dependencies [88eac4f]
- Updated dependencies [9e14070]
- Updated dependencies [9e14070]
- Updated dependencies [40a70c2]
- Updated dependencies [e59f7b8]
- Updated dependencies [6541e90]
- Updated dependencies [3fa96e0]
- Updated dependencies [dd88a31]
- Updated dependencies [4144c5f]
- Updated dependencies [d64b7c3]
- Updated dependencies [129d669]
- Updated dependencies [79174da]
- Updated dependencies [9ea42f2]
- Updated dependencies [1c1e516]
- Updated dependencies [59d6496]
- Updated dependencies [e3202dc]
- Updated dependencies [6d7f66f]
- Updated dependencies [9ea42f2]
- Updated dependencies [a22dc8e]
- Updated dependencies [93bbe77]
- Updated dependencies [79174da]
- Updated dependencies [24dc884]
- Updated dependencies [7bf348a]
- Updated dependencies [a22dc8e]
- Updated dependencies [e13fcb6]
- Updated dependencies [d903ac6]
- Updated dependencies [06a10bf]
- Updated dependencies [56d4c04]
- Updated dependencies [9af38cb]
- Updated dependencies [f54b3bd]
- Updated dependencies [52c76fa]
- Updated dependencies [f54b3bd]
- Updated dependencies [0f4d653]
- Updated dependencies [56e79a7]
- Updated dependencies [52c76fa]
- Updated dependencies [a22dc8e]
- Updated dependencies [98eb9cd]
- Updated dependencies [dfc713d]
- Updated dependencies [460d50b]
- Updated dependencies [7247fc9]
- Updated dependencies [1c1e516]
- Updated dependencies [4f37e20]
- Updated dependencies [5e4644e]
- Updated dependencies [8e49188]
- Updated dependencies [8e49188]
  - @usine/executor@0.5.0
  - @usine/core@0.6.0
  - @usine/config@0.5.0
  - @usine/agents@0.6.0
  - @usine/github@0.4.0
  - @usine/engine@0.6.0
  - @usine/expression@0.5.0
  - @usine/durable@0.2.1

## 0.4.0

### Minor Changes

- 8ea9f5b: The run page shows how many processes the kernel killed for memory in an attempt's containers on an SSH worker, and separately gives the memory limit of the last container with recorded kills, under the attempt's outcome (#600). Before, a command that needed more than `memory_mib`, such as Chromium or Vitest during `pnpm test`, was killed while the container kept running, and only the agent saw it.
  
  - Before the release removes an attempt's container, it reads the `oom_kill` count of the container's cgroup from `/sys/fs/cgroup/memory.events`, and counts one more for each start after the kernel killed the container's init, since a start gives the container a new cgroup. A count above zero is recorded through `Sink.outOfMemory` with the container's ID, and a warning logs it as `The kernel killed processes in the container for memory`. A reattachment runs the attempt in a new container, whose kills add to those of the earlier container. A count that can't be read or recorded is logged and doesn't stop the removal.
  - `@usine/core/attempt` exports `OutOfMemoryKills`, with `kills` and `memoryMib`, `ContainerOutOfMemoryKills`, which adds the `container` ID, `totalOutOfMemoryKills`, and `Attempt.outOfMemory`. `@usine/core/worker` exports `ContainerId`. `AttemptChannel.Sink` has `outOfMemory`, which takes one container's kills.
  - `RunStore.recordOutOfMemory` stores each container's kills in the new `out_of_memory_json` column of `usine_attempts`, and replaces the count of a container recorded before. `Attempt.outOfMemory` and `AttemptView.outOfMemory` add up the kills of the attempt's containers, with the memory limit of the last one, or return none and null.
- b3e696a: Adds the `cloudflare` Worker kind, which runs each attempt in its own Cloudflare sandbox ([#551](https://github.com/basaltbytes/usine/issues/551)).
  
  - `@usine/cloudflare` is the Worker that you deploy to your Cloudflare account: a Durable Object per attempt that owns one container from a named image, a WebSocket exec stream whose commands keep pid, log, and exit-code files so a dropped stream can attach again, a stop that ends every process that a command started, including what it left running after it exited, a keepalive alarm that also keeps a held sandbox running, an image init that records the platform's SIGTERM, and outbound handlers that add the attempt's installation token for `github.com` and `api.github.com` and the provider API key for Claude Code and Codex, only on the provider routes that the harnesses call. Each sandbox applies its credential changes one at a time and refuses credentials older than the ones it holds, so a delayed renewal can't undo a revocation. The container receives no credential and reaches no other host, except the hosts in `ALLOWED_HOSTS`. Every request needs the Cloudflare Access service token headers. The package also exports the sandbox API contract, the stream messages, and the harness environment, and ships the Wrangler configuration and the image's Dockerfile.
  - `@usine/config` accepts `kind: cloudflare` workers with `worker_url`, `access_client_id_env`, `access_client_secret_env`, `image`, `instance_type` (default `standard-4`), and `llm_providers`, each with an `api_key_env`. `@usine/core` adds `cloudflare` to the Worker kinds, and the `CloudflareInstanceType`, `CloudflareImageName`, and `CloudflareLlmProvider` schemas.
  - `@usine/executor/cloudflare` creates a sandbox per attempt, checks the attempt's harness version in it before it grants credentials, runs each child, git, and gh command in it through the sandbox shell, renews the installation token in the Worker, stops the sandbox's commands and destroys it when the attempt ends, revokes the credentials of a sandbox that it keeps and holds it until it reconciles or destroys it, drains an attempt within the platform's 15 minutes after SIGTERM by salvaging its checkout and failing it retryably, reattaches a live attempt after a restart, and destroys a worker's orphan sandboxes. Sandbox names and orphan cleanup are scoped to the usine instance, the GitHub App, so instances that share a deployed Worker keep apart. Preflight checks the Worker's health route, its image, the provider keys, and the image's Claude Code and Codex versions. Each child reports the outbound handler's API key as its credential, so a Codex child runs without a ChatGPT login check, and Claude Code and Codex children count in the API keys pool.
  - `@usine/orchestrator` runs the instance on the Cloudflare executor when every worker is `cloudflare`, and its new `/cloudflare` subpath reads each worker's Access service token and provider keys at startup.
  
  Sandboxes can't be kept in the EU: the Sandbox SDK 1.0 needs the `durable_object` scheduling policy, which rejects `jurisdiction` placement.
- 9be864d: Two instance folders that share a GitHub App and an SSH worker machine no longer remove each other's attempt containers at startup.
  
  - `usine up` reads the instance ID from `.usine/instance-id`, and writes a new UUID there at its first start. A file that doesn't contain a UUID stops `usine up` with status 1 instead of being replaced, because with a new ID usine no longer removes the containers it left before.
  - Each attempt container gets the label `dev.usine.instance-id=<instance ID>` beside `dev.usine.instance=github-app-<App ID>`, and a process removes only the containers that have both its labels. A container that an earlier version left after a crash has no ID label, so no process removes it; remove such containers once with `docker rm`.
  - `@usine/core/instance` adds `InstanceId`. `SshExecutorOptions` requires `instanceId`, and `runtimeLayer` and `workerEngineLayer` in `@usine/orchestrator` take it after the instance directory.
- b2df567: An SSH worker's attempt containers get CPU, memory, and process limits derived from the machine for each limit that `workers[].container` leaves out of `usine.yaml`. Preflight reads the machine's CPUs (`nproc`), `MemTotal`, and the lower of `kernel.threads-max` and `kernel.pid_max`, subtracts a reserve for the machine's own processes (0.5 CPU, 1024 MiB, 1024 tasks), and divides by `max_concurrent_attempts`. A machine with 4 CPUs and 8 GiB gives each container 3.5 CPUs and 7168 MiB with one slot, and 1.16 CPUs and 2389 MiB with three. A value in `usine.yaml` still wins. A provisioned worker derives the limits for one attempt on its first machine each day, and its machines keep them until the next day's first machine.
  
  - `SSH Worker runs each Attempt in its own container` logs the limits each time the executor records them, including for a container started before any preflight on the worker, and `SSH Worker preflight verified` logs them at preflight, with `derivedLimits`, `slots`, `machineCpus`, `machineMemoryMib`, and `machineTasks`. The **Workers** page shows the limits that the last preflight applied and which ones it derived.
  - `WorkerContainer.cpus`, `memoryMib`, and `pids` in `@usine/config`, and the same fields of `SshWorkerAddress.container` in `@usine/executor/ssh`, are `Option`s; `None` derives the limit.
  - `PreflightReport` has `containerLimits`, and `MachineGrant.checked` is a `MachineCheck` with the checked brains and the limits. `@usine/core/worker` exports `ContainerLimits` and `CONTAINER_LIMITS`, the names of its fields.
  - `WorkerPreflight` keeps the last limits that a machine check applied, and `WorkerConfigurationView.containerLimits` returns them. `ContainerView` returns null for a limit that `usine.yaml` leaves out.
- 9c7ea97: Requires `effect` 4.0.6 instead of 4.0.0-rc.111, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.0.6 ([#494](https://github.com/basaltbytes/usine/issues/494)). The operator API still answers a request body with an unknown key with 400 and `InvalidRequestError`, through `HttpApi.PayloadParseOptions` on its group. Effect 4.0 ignores the payload annotations that did this before.
- ac701f0: A free worker slot goes to the waiting run furthest along the pipeline, not to the run whose event arrived first. Before, later stages such as review and finish waited behind every queued first-stage run when the worker was full.
  
  The scheduler ranks waiting runs with `leaseOrder` (`packages/orchestrator/src/lease-order.ts`): a reservation that names a worker, then a run of a loop with `priority`, higher first, then a run by the lane its trigger matched, later lane first, then any other run. Event order ranks runs at the same position. The lane is the first lane in the repository's `lanes` with a label of the item in the run's event, which is the lane the board keeps a running card in. Each lease logs `Worker slot leased in lease order` with the run, the loop, `positionSource`, `position`, and `passed`.
  
  `@usine/config/loop` adds `LoopPriority` and `LoopFile.priority`, parsed from the optional `priority` key of a loop file, a positive integer.
  
  `StepExecutor.reserve` takes the run ID as its first argument.
  
  `WorkerStatus.queue` lists the waiting runs in lease order (`QueuedRun`). `QueuedForWorkerView` adds `ahead`, the number of runs before the run in the queue, or null if the scheduler doesn't queue it. The Overview shows it as `Waiting for a free worker slot, behind 2 runs`.
- 6388474: Record the time and configured operator of each failure resolution. Include resolutions in the failure-to-answer median, with separate retry and resolution figures, and refresh cached statistics after resolution. Preserve the first resolution across repeated requests and later retries.
- 7d338a2: `usine up` can export its spans over OTLP/HTTP. Add a `tracing` block with `otlp_url`, the collector's traces endpoint without credentials or a query string, and an optional `service_name` to `usine.yaml`. Without the block, no spans are exported. A reload refuses a changed `tracing` block with `RestartRequiredError`.

### Patch Changes

- 1f7b315: Change the license from MIT to AGPL-3.0-only. Versions published before this one stay under MIT.
- d819599: Attempts commit as the GitHub App's bot account on every worker kind. Before, a local worker's commits took the identity in the operator's global git config, unless the agent passed one itself.
  
  `@usine/core/worker` adds `BotAccount`, a bot's `BotLogin` and `BotUserId`, with its ID-based noreply address in `noreplyEmail`. `GitHubApp.botAccount()` returns the App's bot account, read from `GET /users/<slug>[bot]` once per App slug; the bot's user ID differs from the App ID.
  
  `CheckoutRequest` requires `commitAuthor`. The local, SSH, and exe.dev executors set it as `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL` in the parent's and children's environment, which git prefers to `user.name` and `user.email` in any config. The values aren't secret, so remote workers export them in the command line and the machine's sshd needs no `AcceptEnv` change.
  
  The scheduler reads the bot account for each attempt and sets both `commitAuthor` and, on local and SSH workers, `botLogin` from it. If the account can't be read, the attempt fails before preparation: with an infrastructure failure, which is retried, or without a retry if GitHub refused, for example because the App has no installation.
- ceba675: Show the saved harness and model used by Retry and flag agent definition changes in run details. Edit and retry uses the current loaded definition, including when the task and agent name stay the same. Reject cancellation of failed and succeeded runs with a clear error while preserving repeated cancellation of canceled runs.
- 392e165: Needs attention no longer lists entries about an issue that is closed or a pull request that is closed or merged. Each poll closes the item's cycle-budget ask with the reason `ItemClosed` and records it in the new `usine_cycle_ask_closures` table. The closure isn't a reset: the item keeps its generation and reservations, so a reopened item at its limit asks again. A failed run on such an item keeps `canResolveFailure` but isn't listed, and its drawer says `Issue closed`, `Pull request closed`, or `Pull request merged`.
  
  Adds `CycleBudgets.close` and `CycleBudgetAskCloseReason` to `@usine/engine/cycle-budget`, `ItemProjectionReader.get` to `@usine/engine/item-projection`, `RunDetailView.settledItemState` to `@usine/orchestrator/operator`, and `SettledItemState` to `@usine/config/board`.
- 80f2eb6: **Discard leftovers** removes the Codex homes of the discarded attempts from an SSH worker that `usine.yaml` no longer declares. `StepExecutor` has a new required member, `discard(worker, attempts)`, which `RunEngine.discardLeftovers` runs after it stops tracking the attempts, and which never fails. The checkouts stay for the operator to remove.
  
  The SSH executor records how to reach each long-lived worker's machine when it adds the worker, in the new `SshExecutorOptions.workerRecordsDirectory`: its destination, port, identity file, and root, without secrets. `sshWorkerRecordsFor(directory)` from `@usine/executor/ssh` returns `discard`, which reads that record and removes `<root>/workers/<name>/codex/<attempt>` for each attempt over SSH. Without a record, or if the machine can't be reached, it logs that and removes nothing. The orchestrator records SSH workers in `.usine/ssh-workers/` in the instance directory and passes that `discard` to `StepExecutor` with every executor kind, so a discard still works after `usine.yaml` replaces the SSH workers with workers of another kind.
- 80f2eb6: An SSH worker no longer keeps the Codex home of an attempt that a crash ended. `Executor` has a new required member, `sweep`, which removes the files on the workers that no attempt holds or can use, and never fails. `StepExecutor.sweep` in the orchestrator's scheduler runs it before the sweep of provisioned machines, after startup recovery and at each reconcile.
  
  The SSH executor's sweep lists `<root>/workers/<name>/codex/` on each worker with its own machine and removes each Codex home whose attempt has no checkout there and that no attempt in this process holds. An attempt holds its Codex home from before the executor writes it until cleanup removes it, so a running attempt keeps its home, and so does a checkout that startup keeps for a reattachment. The local, exe.dev, and Cloudflare executors remove nothing.
- 3d54b01: Codex sessions now have a price. `SessionTokensUpdated` has an optional `breakdown` of input, cached input, cache write, and output tokens, which Codex children report. `@usine/agents/openai-prices` exports `openAiPrice`, which prices a breakdown at OpenAI's API rates for the models that the supported Codex CLI versions list.
  
  Run and task usage prices a Codex session that its harness didn't price from that table, marked as an estimate in the ChatGPT plan and not in the API keys pool. ChatGPT plan sessions that Pi prices keep Pi's figure, now shown as an estimate. A Codex model without rates stays unpriced and is logged once. The run page shows ChatGPT plan prices instead of `No dollar rate`.
- 4c63872: The orchestrator's requests to GitHub and to the gateways' admin APIs no longer send `traceparent` and `b3` headers. Neither service joins usine's traces, so the headers only exposed trace IDs. Each request still has a client span.
- b689685: Board items now include their GitHub state (`BoardItemLink.state`), so every view that lists an item can show whether it is open, closed, or merged.
  
  The web UI shows each issue and pull request the same way on every page: its GitHub icon and number in GitHub's state colour, linked to GitHub. A task is named after its earliest issue, or its pull request if it has no issue, with that item's number inline in the title. The run page, the run drawer, and the task page share one header. Run actions depend on the run's state: for a question from the agent, **Mark answered** is the primary action, and actions that apply less often are under **More actions**.
- 4c63872: `LoopFileView` adds `priority`, the loop file's queue priority, or null if it sets none. **Configuration** > **Loops** shows it on the loop's page.
- dfd0936: Polling fetches an open pull request again only when change detection reports it, its base branch head moved or can't be read, or its `mergeable` is `UNKNOWN`, instead of on every poll. Each poll reads each base branch head with one conditional request. `GitHubPolling` adds `baseRefHead`, `@usine/github/polling` exports `BaseRefName` and `BaseRefHead`, and `PullRequestPayload.baseRefName` is a `BaseRefName`.
- cd25ce0: The operator API adds `GET /api/statistics?window=7d|30d|all` (30 days by default), which computes from the stored runs, their usage, and the stored items how the factory ran in the window: closed runs by outcome, loop, agent, and harness, model, and effort; run and attempt time with median and 90th percentile beside the mean; tokens per pool and the cost of priced runs; runs closed per day; first-pass merges and lead time to merge; queue wait, attempts per run, and slot use per worker; and Needs attention entries with their waits. `RunReader.closedSince` reads the runs closed since a time.
  
  The overview ends with a Statistics section that shows these as figures and charts, with a switch between 7 days, 30 days, and all runs.
- b6f6afe: `GET /api/statistics` now returns the tasks done in the window, a task being done when its pull request merges: each task's time from its first run to the merge with the median, the split of task time between the loops' attempts and waiting, each loop's median run time, the share of tasks with no second round, the operator actions per task, and the tokens per task by loop, with a cost only when every session has a price. The run statistics move to `GET /api/statistics/runs`, which reports medians only.
  
  The Statistics section now leads the overview with four blocks: Tasks done, Time per task, First time right, and Tokens per task. The run statistics sit behind a collapsed Details disclosure and load when it opens.
- 962517f: Refresh open pull requests while check rollups are pending or expected, including absent rollups on blocked pull requests. Polling observes completed checks without waiting for a pull request update or base-branch movement.
- 4c63872: `Waiting for a free worker slot, behind N runs` counts the fewest runs that take a worker slot first, so the count doesn't overstate with several workers. A run that waits for a slot on its reattached attempt's worker counts only on the open worker with the fewest such runs: it no longer counts while another worker has none, and it still counts when every worker has one. `QueuedRun` adds `ahead`, which the desk now reads instead of the run's index in `WorkerStatus.queue`, and the `Run waits for a worker slot` log uses the same count.
- 5bc5cf5: The Board places a running card by its Item's current labels first. While a Task's newest open Run is `Running` and its current Item is open, the card goes to the first label lane that matches the Item's current labels, so a card moves to In progress as soon as `start-dev` swaps `ready-for-agent` for `agent-in-progress`. The card stays in the lane its Run's trigger matched, read from the Run's Event, only if the current labels match no label lane, for example after a Loop removes its trigger label and sets no other. The Task page names the same lane, and a Board move records the lane the card showed in.
- f01e5f2: Salvage commits and salvage rebases are authored and committed by the attempt's `commitAuthor`, the GitHub App's bot account, on every worker kind. Before, they used `usine <usine@basaltbytes.dev>`, which no GitHub account owns. The executor's git commands on a checkout now set the same `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables as the attempt's children.
  
  `Executor.recover` takes a third argument, `commitAuthor`: an effect that returns the salvage commit's author. It runs only before a salvage, so removing the checkout of a succeeded or `read` attempt doesn't read it, and its failure leaves the checkout for a later reconciliation. The orchestrator passes the App's bot account.
- 4c63872: A board card no longer shows the failure note, run line, or **Retry** of a failed run on an issue that is closed or a pull request that is closed or merged. `BoardTaskView.run` now prefers a run that needs the operator by the same check as `needsYou`, so such a run gives way to the task's open run. The run keeps **Retry** on the task page and the run page.
- 770b9a4: A failed run on an issue that is closed or a pull request that is closed or merged no longer sets the project's status to `needs-you` or marks its board card and task as needing attention. The project status, the card, the task, and Needs attention now use the same check, so a project no longer shows `needs-you` with an empty Needs attention list.
- 2183c07: An SSH worker whose machine has Docker runs each attempt in its own container, so attempts on one machine can't read each other's checkouts, tokens, caller tokens, or processes.
  
  - The container runs the image that `workers[].container.image` names in `usine.yaml`, or `ghcr.io/basaltbytes/usine-worker` at the harness versions of the release (`ATTEMPT_IMAGE` in `@usine/executor/ssh`). `cpus`, `memory_mib`, and `pids` limit each container.
  - It mounts only the attempt's checkout and the SSH user's harness login files read-write, and its cached clone and credential directory read-only. It uses the machine's network and gets the attempt's variables, secrets included, on `docker run`'s standard input.
  - Every command for the attempt runs in it with `docker exec`: the children, git in the checkout, the harvest, the salvage, the pre-push hook, and the attempt's harness check. The checkout is a repository of its own that reads the cached clone's objects through an alternate.
  - The container is removed with the checkout. Before a process starts its first container on a worker, it removes the containers that earlier processes of the instance left on that machine.
  - Preflight checks Docker, pulls the image, checks the image's user ID, and probes the harnesses in a container from the image. Only a machine without Docker, whose SSH user has no Docker access, runs attempts as the SSH user; preflight reports the worker as degraded in the log, on the Workers page, and on the desk. With Docker, a Docker that doesn't answer fails preflight.
  - A file outside every container's mounts records each checkout that a container had, so a reattachment or recovery never runs git in it as the SSH user, whatever the attempt changed in the checkout. A checkout from before Docker on a machine that now has it, or a container's checkout on a machine that no longer has Docker, is refused and left for the operator.
  
  `Executor.preflight` returns a `PreflightReport`, `SshExecutorOptions` takes the `instance` label, `SshWorkerAddress` takes `container`, and `RemoteShell` takes an optional `container` that wraps each command line in `docker exec`. `infra/worker-image/Dockerfile` defines the image, and cloud-init installs Docker.
- 9782e74: An SSH worker can set `provisioner` instead of `destination` in `usine.yaml` to create a machine for each attempt, a Hetzner Cloud server from a snapshot or a Boat sandbox, and delete it after the attempt. A failed creation isn't an attempt failure: the run keeps its place in the queue, and the worker pauses its creations with a backoff. Preflight checks the provider's token and resources without creating a machine, and refuses a harness without a credential outside the machine: the gateway's, or an API key from `provisioner.api_keys`: `anthropic` for Claude Code, `openai` for Codex. The executor connects to each machine only with a host key known before the first connection: one it generates and sets through a Hetzner server's user data, or the one that Boat's API returns. The other checks run on the worker's first machine each day. `infra/hetzner/snapshot.sh` builds the Hetzner snapshot.
- 40be06c: A task's time in the overview statistics now ends at its last run's close instead of its merge, so the wait for the operator to merge a ready pull request is left out. A run still open at the merge counts until the merge. The time split per loop uses the same span.
  
  The median price of a task now covers the tasks whose sessions all have a price, instead of disappearing when one session lacks a price. `TaskCostView` has the count of priced tasks in `tasks`. The overview shows the median price beside the median time in usine, and the line under the blocks counts the tasks left out of it.
- 905bbc4: Cache task and run statistics per window for up to five minutes. Repeated requests reuse computed views while the instance and store revision remain unchanged. Run closure, retry, close-time changes, and item or budget updates invalidate the cache. Concurrent requests share computation, and debug logs report hits and misses.
- a55ab58: Each run is now a trace of its own: its root span, `RunDriver.drive`, links to the span that launched the run, such as a poll cycle or an approval request. The **Settings** configuration page shows the `tracing` block, and a reload refused for a changed `tracing` block links to it. A malformed `OTEL_RESOURCE_ATTRIBUTES` now stops `usine up` with a message that names the key, instead of crashing it. The web UI no longer sends trace headers.
- e5d9dcb: Fixes two cases where usine acted as if an attempt's parent task had stopped when it couldn't confirm the stop. The executor salvaged and removed the attempt's worktree under a parent task that could still run, and the run's retry, or the next run of the loop on the item, could start on another slot or worker beside it.
  
  While a stop is unconfirmed, the executor now keeps the worktree without salvage, and the next confirmed stop salvages and removes it. No run of the loop starts an attempt on the item until a reconcile confirms the stop. The run page and the item's stalled entry on **Overview** show **Waiting for attempt \<n\> to stop on \<worker\>**, and the **Needs attention** entry says that no new attempt starts on the item.
  
  `StepExecutor.interrupt` and `Executor.cancel` take a `StopReason` (`cancel`, `failed`, or `startup`, from `@usine/core/attempt`), which the executor logs. `UnconfirmedStop` records the run's loop and item and the reason, `RunDetailView.unconfirmedStop` names the attempt that an open run waits for, and the desk's stall reasons gain `WaitingForStopView`.
- a5ed825: Fixes a canceled attempt that gave up its worker slot when usine couldn't confirm that its parent task stopped, so another attempt could start on that worker beside the task. The attempt now keeps its run's slot, also after its execution acquired the checkout and without a restart. Each reconcile retries the stop and frees the slot once the stop succeeds. After a restart, startup still occupies a slot for each closed attempt whose stop it can't confirm.
  
  `RunEngine.cancel` moves the slot of the run's fiber to the attempt before it stops the parent task. `UnconfirmedStops` in `@usine/engine/engine` lists the attempts whose stop the engine retries, and `UnconfirmedStops.empty` lists none; `OperatorObservation` requires it. **Needs attention** shows each attempt as an `UnconfirmedStopNeed`, **\<loop\>: parent task not stopped**.
- 4c63872: **Needs attention** no longer lists the approval or failure of a run in a repository that `usine.yaml` no longer lists. Such a repository has no project, so the entry had no project status to match.
- Updated dependencies [1f7b315]
- Updated dependencies [9be864d]
- Updated dependencies [8ea9f5b]
- Updated dependencies [d819599]
- Updated dependencies [2f78d3a]
- Updated dependencies [1514af9]
- Updated dependencies [ceba675]
- Updated dependencies [392e165]
- Updated dependencies [b3e696a]
- Updated dependencies [80f2eb6]
- Updated dependencies [80f2eb6]
- Updated dependencies [4942c44]
- Updated dependencies [113d150]
- Updated dependencies [80f2eb6]
- Updated dependencies [3d54b01]
- Updated dependencies [9be864d]
- Updated dependencies [4ef6777]
- Updated dependencies [b2df567]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [bf21f9c]
- Updated dependencies [dfd0936]
- Updated dependencies [cd25ce0]
- Updated dependencies [d82c6cd]
- Updated dependencies [266986a]
- Updated dependencies [4c63872]
- Updated dependencies [ac701f0]
- Updated dependencies [9077f43]
- Updated dependencies [6388474]
- Updated dependencies [4c63872]
- Updated dependencies [afbac5c]
- Updated dependencies [f01e5f2]
- Updated dependencies [fdbad56]
- Updated dependencies [fdbad56]
- Updated dependencies [9827419]
- Updated dependencies [7d338a2]
- Updated dependencies [2183c07]
- Updated dependencies [9782e74]
- Updated dependencies [a55ab58]
- Updated dependencies [e5d9dcb]
- Updated dependencies [a5ed825]
  - @usine/agents@0.5.0
  - @usine/config@0.4.0
  - @usine/core@0.5.0
  - @usine/durable@0.2.0
  - @usine/engine@0.5.0
  - @usine/executor@0.4.0
  - @usine/expression@0.4.0
  - @usine/github@0.3.0

## 0.3.0

### Minor Changes

- d866d8f: Adds `item` to `ApprovalNeed` in `@usine/orchestrator/operator`: the item that the waiting run would work on, or null if no board card shows it.
  
  Restyles the web UI with Catppuccin Mocha, Inter, and JetBrains Mono. **Needs you** shows each approval with its loop and task, and the board lists label lanes first, collapses Unmapped and closed-item lanes, keeps lane headings visible while scrolling, and labels the arrow between two lanes with the loops working in the left one.
- 0fc7e8f: An attempt reports when its worker stops responding or a child can't reach its model provider. These reports don't stop or fail the attempt.
  
  Adds the payloads `WorkerUnresponsive`, `WorkerResponsive`, and their union `WorkerNotice` to `@usine/core/attempt/channel`, and the session events `ProviderRetrying` and `ProviderRecovered`, with the `ProviderRetries` count, to `@usine/core/agent/session`. Adds `notify` to `AttemptRuntime` in `@usine/durable/attempt-runtime`, which records a `WorkerNotice` in the transcript, and adds both worker payloads to `TranscriptPayload` in `@usine/orchestrator/operator`.
  
  On SSH and exe.dev workers, the executor probes the worker over a new SSH connection every minute, with `ConnectTimeout=20` and a 45-second limit. The run page shows the reports as yellow lines, and the current activity says what isn't responding and since when.
- f060b57: Removes `updatedAt` from `BoardTaskView` in `@usine/orchestrator/operator`. Remove the field from code that constructs a `BoardTaskView`.
- 0275eff: Adds attempt end times: `Attempt.endedAt` in `@usine/core`, an `ended_at` column in `usine_attempts`, and `AttemptView.endedAt` in `@usine/orchestrator/operator`. Attempts that ended before this change have no end time.
  
  The board shows each lane's labels, in their GitHub colors, and item states under its name. A card shows a run only while the run is open or failed and unresolved, with the time since the run opened, its current attempt started, or it failed, and the card menu lists only the actions that apply.
- a386108: Adds `BoardTaskView.loops`: the loops, paused ones included, whose trigger matches one of the task's items. `OperatorObservation.layer` provides `LoopMatches` to the overview.
  
  On the board, a card whose item is on the overview's **Not moving** list shows the reason and the action that moves it again. The arrow between two lanes lists the loops whose trigger matches a task in the left lane and marks paused ones.
- d062b4d: Fixes Claude children failing when two attempts start on one worker and share its Claude login. A Claude child whose first turn fails with `Failed to refresh OAuth token: another Claude Code process ...` without spending tokens restarts after 15, 30, then 60 seconds.
  
  Adds `ClaudeLoginLock` and `ChildRequest.worker` to `@usine/agents/runtime`, and exports `claudeLoginLockLayer` from `@usine/executor`. `claudeChildLayer`, `claudeChildBackendLayer`, the local, exe.dev, and SSH executor layers, the `@usine/durable/live` `layer`, and the `@usine/orchestrator` worker compositions require `ClaudeLoginLock`. Provide one `claudeLoginLockLayer` to both the executor and the attempt runtime.
- af28e0e: Adds an optional `at` to `Comment` in `@usine/core/step/result`: the time GitHub says the comment was posted. `TaskCommentView` in `@usine/orchestrator/operator` replaces `at` with `postedAt` and `attemptEndedAt`, and the task page dates comments and reviews by when they were posted.
- 56ce81e: Adds `GET /api/configuration`, which returns the parsed instance folder with its runtime state: loops, agents, workers, gateway settings (the admin token's variable name only), repositories, settings, and quarantined loops and invalid agents with their errors. It also responds in setup mode.
  
  `@usine/orchestrator/operator` exports `OperatorConfiguration` and `ConfigurationView`, and `stepExecutorLayer` provides `WorkerStatus` from `@usine/orchestrator/worker-status`. The web UI adds a Configuration section with read-only pages for loops, agents, workers, repositories, and settings, each with a **Reload configuration** button.
- 0799f4f: The exe.dev worker runs its Pi parent in the orchestrator as a durable task and its Claude Code and Codex children on the VM over SSH, so an exe.dev attempt reattaches after an orchestrator restart instead of failing. A Pi brain is unavailable on exe.dev.
  
  `@usine/executor/exe-dev` requires an `AttemptRuntime` and no longer launches the run host: it removes `ExeDevExecutorOptions.runHost`, `RunHostCommand`, and the `run-host` worker capability, and `ExeDevExecutorOptions.ssh` takes an `SshCommand` from `@usine/agents/child-host`. Preflight runs the `@usine/agents/preflight` checks on the VM over SSH, and the `@usine/orchestrator/exe-dev` `layer` requires an `AttemptRuntime`.
- 31137ed: The executor opens and maintains its own SSH forward to each gateway's admin API (#249). In `@usine/config/factory`, `gateway.destination` and `gateway.admin_port` replace the admin API URL.
  
  `@usine/core/worker` adds `GatewayAdminPort`, `SshWorkerGateway` in `@usine/executor/ssh` takes `destination` and `adminPort` instead of `adminUrl`, and `sshWorkerAddressesOf(config)` in `@usine/orchestrator/ssh` passes both to the executor. The executor restarts a closed forward with a backoff from one second to one minute, sends a failed admin request once more through a reopened forward, and checks at preflight that the forward opens.
- af28e0e: An attempt that fails or is canceled records the comments and reviews it posted on its run's item, and the task page lists them for every ended attempt.
  
  Adds `Attempt.comments` and `AttemptChannel.Sink.comments` to `@usine/core`, `harvestPostedComments` to `@usine/core/step/harvest`, and `RunStore.recordComments` with a `comments_json` column in `usine_attempts` to `@usine/engine`. `TaskView.comments` in `@usine/orchestrator` includes these comments, newest first.
- 66f6b0b: Adds `GET /v1/providers` to the gateway admin API. It returns an `LlmProviderList` (`@usine/gateway/admin`) of the LLM providers the gateway has a credential for, with the credential kind, `api-key` or `subscription`, but never the credential; `@usine/core/worker` adds `GatewayCredentialKind`.
  
  `ChildSession` records `gatewayCredential`, `brainPool(brain, gatewayCredential)` takes it, and the new `sessionPool(session)` reads a recorded session's pool, so a Claude Code child whose gateway used an API key counts in `apiKeys` and is priced at the model's API rate. `AttemptRequest` (`@usine/durable/attempt-runtime`) requires `gatewayCredential`.
  
  At preflight, the SSH executor reads the gateway's Anthropic credential kind for a worker whose `llmProviders` lists `anthropic`. A gateway without an Anthropic credential fails preflight with a `gateway` capability error, and a gateway too old to respond keeps the Claude plan pool with a warning.
- b49ed35: `harvestFacts` records the comments and reviews that the attempt's bot login posted on its run's item since the worker prepared the checkout, as `Comment` facts. An attempt whose parent's last turn answered the operator succeeds if it posted a comment or review on the item, instead of failing with `AgentFailure`.
  
  Adds `BotLogin` to `@usine/core/worker`, `Comment.kind` (`CommentKind`) to `@usine/core/step/result`, `RunSpec.preparedAt` and `RunSpec.botLogin` to `@usine/core/attempt/channel`, and `CheckoutRequest.botLogin` to `@usine/executor`. `stepExecutorLayer` and the local, SSH, and exe.dev engine compositions require `GitHubApp`.
- 91e2b70: A loop file can set `permissions: read` to give its attempts a GitHub token that can't push (ADR 0011, amendment of 2026-10-19). The default, `write`, keeps the current token, and a `read` token keeps `pull_requests: write` and `issues: write`, so review loops still post.
  
  Adds `LoopPermissions` to `@usine/core/loop`, `LoopFile.permissions` to `@usine/config/loop`, and a permission level to `GitHubApp.workerToken`, `CheckoutRequest`, `CredentialProvider.issue`, and the engine's run records; a migration adds `permissions` to `usine_trigger_events`, with `write` for existing events. An exe.dev worker refuses `read` attempts with a `credentials` `WorkerCapabilityError`, a `read` checkout gets a pre-push hook that explains the refusal, and a failed `read` attempt is removed without salvage.
- 75a4fcf: The web UI opens on the desk instead of the Projects list. The desk shows **Needs you**, **Running now** (attempts in flight, with connectivity warnings), **Not moving** (matched items with no running attempt, each with the reason and the action that moves it again), **Last outcomes** (the 10 most recently closed runs), and each worker's slots and last preflight; the sidebar lists projects under a Desk entry.
  
  Adds `RunReader.sightings` (`LoopSighting`), `OperatorObservation.desk` (`DeskView`), the `LoopMatches` service, `PollCycle.repositoryPolls`, and `GET /api/desk`, which also responds in setup mode. A not-moving item has one reason: `AwaitingApproval`, `SuppressedForOperator`, `CycleBudgetUsedUp`, `RunFailed`, `ClosedUnchanged`, `LoopPaused`, `QueuedForWorker`, or `AwaitingPoll`. `OperatorObservation.layer` requires `ExpressionEngine` and `WorkerStatus`, and `WorkerStatus.idle` serves a process that runs no attempts.
- 562ba5f: Adds `mergeable` and `mergeStateStatus` to the pull request payload for `pr` triggers and prompts, and the board marks conflicting pull requests. Each poll refreshes known open pull requests, so base changes and late mergeability results update the board and trigger loops.
- 99164fa: The local worker runs its Pi parent in the orchestrator as a durable task, and a live attempt reattaches after an orchestrator restart instead of failing.
  
  `@usine/executor/local` requires an `AttemptRuntime`, drops `LocalExecutorOptions.runHost`, probes harnesses with `@usine/agents/preflight` (override with `harnessReadiness`), and passes the parent task only the attempt's allowlisted environment. Adds `Executor.isLive`, `CheckoutRequest.reattach`, `StepExecutor.isLive`, `StepExecution.reattach`, `AttemptRecovery.open`, and `@usine/core/step/harvest`; `RunStore.beginAttempt` takes the run's live attempt id and can reattach it without spending a retry. The orchestrator's local `layer` requires the `AttemptRuntime`, and `runtimeLayer` provides `@usine/durable/live` on the instance directory.
- 3088f0e: Before a queued event opens a run, the engine rechecks whether the loop's trigger still matches the item through the new `TriggerCondition` port (`@usine/engine/trigger-condition`), which `layerWithDatabase` and the local SQLite layer require. An event that no longer matches is revoked, and a check that can't complete opens the run as before.
  
  The orchestrator rechecks against a fresh GitHub snapshot, so a run that pushes a commit and then swaps its trigger labels no longer starts a second run.
- 39f8d4b: Loops, agents, and the `labels`, `repos`, `settings`, and `operator` keys of `usine.yaml` reload without a restart; new runs use the new configuration, and an open run keeps its agent. An invalid `usine.yaml` fails the reload with `FactoryConfigError`, a changed `workers` or `webhooks` block fails it with `RestartRequiredError`, and both keep the running configuration.
  
  `@usine/orchestrator/current-instance` exports `CurrentInstance`, whose `reload` returns an `InstanceReload` of what changed, and the operator API adds `POST /api/instance/reload`. `Orchestrator.run`, `PollingTriggers.run(current)`, `ScheduleTriggers.run(current)`, `runtimeLayer(instanceDirectory)`, `triggerConditionLayer`, `gitHubCredentialLayer`, and the worker layers read the instance through `CurrentInstance` instead of taking a loaded instance.
- 419bbd7: An accepted reload starts the next poll cycle at once, but still waits for a time GitHub asked for, such as a rate-limit reset. If the reload adds a brain that no running agent has, it preflights that brain on every worker first, and a failure rejects the reload with the new `ReloadPreflightError`, which names the agents.
  
  `CurrentInstance` adds `changes`, a stream of snapshots, and `registerPreflight`, which `stepExecutorLayer` calls with its worker preflight. `PollingTriggers.run` takes the `get` and `changes` of a `CurrentInstance` instead of an effect that reads the instance.
- af28e0e: A refused `POST /api/instance/reload` returns the refusal's typed fields with `error` and `message`: `blocks` and `fields` for `RestartRequiredError` (409), `agents`, `workers`, and `cause` for `ReloadPreflightError` (409), and `file` and `stage` for `FactoryConfigError` (422). The Configuration section lists what the refusal names, each linked to its page.
  
  `@usine/orchestrator/operator/http` exports `RestartRequiredRefusal`, `ReloadPreflightRefusal`, `FactoryConfigRefusal` (`ReloadRefusal`), `ReloadPreflightFailure`, and `reloadRefusal`, and the derived client decodes a refused reload into one of them.
- 425e240: An accepted reload evaluates new or changed schedule loops at once instead of up to a minute later. `ScheduleTriggers.run` takes the `get` and `changes` of a `CurrentInstance`, like `PollingTriggers.run`.
- ba8e26f: A reload applies `workers` changes without affecting running attempts. A higher `max_concurrent_attempts` preflights the new slots and lets them take waiting runs at once, a lower one retires extra slots as their attempts end, a new worker of the executor's kind takes attempts once preflight passes (the SSH composition re-adds only workers it started with), and a removed worker leaves the scheduler after its last attempt. A changed kind or setting, a renamed worker, or a new worker that the executor can't run still fails the reload with `RestartRequiredError`.
  
  `RestartRequiredError` adds `fields` (such as `workers.build-1.destination`), `ReloadPreflightError` adds `workers` and allows empty `agents`, and `InstanceReload` adds `workers`. `CurrentInstance.registerWorkers`, which takes a `WorkerReload`, replaces `registerPreflight`, and `stepExecutorLayer` takes `StepExecutorOptions` with `startupWorkersOnly`.
- 2fc760a: Renames the item-level hold to suppression, so hold means only the session hold. In `@usine/engine/engine`, the `Held` submission result becomes `Suppressed`, and in `@usine/engine/run-reader`, `LoopSighting.heldBy` becomes `suppressedBy`. In `@usine/orchestrator/operator`, `HeldForOperatorView` becomes `SuppressedForOperatorView`, whose tag is `SuppressedForOperator`. A migration renames the `usine_loop_items` columns `held_by_run_id` and `held_event_id` to `suppressed_by_run_id` and `suppressed_event_id` and keeps their values.
- 42720dd: Operators can mark a failed run's latest failure resolved, clearing its attention flags but keeping its outcome, transcript, and retry controls. Later failures flag it again; stale requests are rejected.
- cba7d35: Operators can run a succeeded or canceled run again. `RunEngine.runAgain` takes a `RunAgainRequest` and records a new event for the run's item state with the dedup key `["operator-run-again", n, <trigger dedup key>]`; it returns `Claimed` or `CycleBlocked`, and fails for a run in another state or while another run of the loop is open on the item.
  
  Adds `canRunAgain` to `RunState.operatorActions`, `RunAgain` to `@usine/core/run/again`, the `usine_run_again_events` table, `runAgain` to `RunSnapshot`, `RunSummary`, and `RunView`, `Operator.runAgain` with the new `LoopNotFoundError`, and `POST /api/runs/:runId/run-again`. The drawer and run page offer **Run again** and **Edit and run again** on succeeded and canceled runs.
- 36788c2: Runs record who approved them, when, and through which channel, `ui` or `github-ask`. Adds `ApprovalSource` and `RunApproval` to `@usine/core/run/approval`, moves `OperatorLogin` from `@usine/config/factory` to `@usine/core/operator`, and `RunEngine.approve` and `RunStore.approve` take an `ApprovalSource`; a migration adds `channel` and `approver` to `usine_approvals`.
  
  `Operator.approve` takes the loaded instance and approves as the `operator` login in `usine.yaml`. `RunView.approval` is an `ApprovalView`, and the run page shows “Approved by <login> · <time> · from the UI” or “from the GitHub Ask”.
- 6764fa7: The run page shows the worker, duration, token usage per pool and session, and why each attempt began. The outline groups consecutive turns of one session, and its error count includes only what the run ended with or the operator must read.
  
  Adds `AttemptStart` to `@usine/core/attempt/start` (`StartedByEvent`, `StartedByRetry`, `StartedByEditAndRetry`, `StartedByInfraRetry`, `StartedAfterRestart`), `Attempt.start`, `Attempt.reattachedAt`, `SessionTokensUpdated.costUsd`, and `brainPool`. `RunEngine.retry` takes a `RetryRequest`, `Operator.retry` takes the loaded instance, `RunDetailView` adds `worker`, `duration`, and `usage` (`RunUsageView`), and a migration adds `usine_attempts.start_json`, `usine_attempts.reattached_at`, and `usine_runs.next_start_json`.
- ec5c4d4: Adds `BoardMoves` to `@usine/engine/board-moves`, which records the operator's board moves in the new `usine_board_moves` table. `Operator.moveBoardItem` records each move before it sends the label swap, and `Operator.githubChanges` lists a matching label change as a `BoardMovedView`, so the run page shows it as the operator's move.
  
  Moves made before this change still show as the agent's label changes.
- cef956c: Adds `GitHubItemHistory.appChanges(repository, item, since)` to `@usine/github/item-history`, which returns the App's label changes, comments, and reviews on an item as `LabelAdded`, `LabelRemoved`, `Commented`, and `Reviewed`; `Installation` adds `appSlug`. `Operator.githubChanges(runId)` returns each attempt's changes as `RunGitHubChangesView` at `GET /api/runs/:runId/github-changes`, which returns 404 `GitHubItemNotFoundError` for an item that GitHub no longer has.
  
  The run page shows each label change, comment, and review that an agent made on the item where it happened.
- b99cdc8: While a task's newest open run is `Running` and its item is open, the board keeps its card in the first label lane that matches the item's labels when the trigger matched. A loop that removes its trigger label first, such as `review-pr` removing `ready-for-review`, no longer moves its card to a state lane while it runs.
  
  `projectBoard` takes the running runs' events as an optional last argument, and the error type of `Operator.moveBoardItem` includes `RunStoreError`.
- 466e711: When an attempt ends without success, the executor commits uncommitted changes, pushes HEAD to `usine/salvage/<run>/<attempt>`, shows the ref in the run drawer, and checks it out for the next retry.
  
  `max_attempt_minutes` and `max_attempt_tokens` have no default: an absent setting leaves that half of the runaway guard off, and an armed limit steers the parent once at 80% before tripping. Consumed tokens count output plus uncached input for Codex, Claude, and Pi. The attempt channel protocol is version 7, and stored protocol-v6 transcripts stay readable.
  
  Startup reconciles retained and crashed attempts before workflow recovery, work is retained if salvage inspection or a snapshot fails, and local credentials and exe.dev grants renew throughout an attempt.
- 40194a0: The run page's **Resume this session** block gives a command that you can run from your own terminal, also for an attempt on an SSH worker: `cd -- '<cwd>' && claude --resume '<id>'` (or `codex resume --`), wrapped in `ssh -t <destination>`, with `-p <port>` if set, for an SSH worker. **Copy command** copies it as one line.
  
  `AttemptView` in `@usine/orchestrator/operator` adds `workerAccess` (`WorkerAccess`): `LocalWorkerAccess`, `SshWorkerAccess` with `destination` and `port`, or null if `usine.yaml` no longer declares the worker; an exe.dev worker reads as `SshWorkerAccess` to `<name>.exe.xyz`. `OperatorObservation.detail` and `Operator.detail` take the loaded instance as their first argument.
- 7b157ff: Runs attempts on SSH workers behind a gateway, with no GitHub token on the worker machine (ADR 0027).
  
  In `@usine/config/factory`, an `ssh` worker takes an optional `gateway` with `domain`, `destination`, `admin_port` (default 7070), `admin_token_env` (the environment variable that contains the admin token, which never goes in the file), and `llm_providers` (`[anthropic]` if the gateway has the Anthropic credential). `@usine/core/worker` adds `GatewayDomain` and `GatewayLlmProvider`, and `@usine/gateway/admin` exports `AttachmentId`, `InstallationCredential`, `CallerToken`, and `GATEWAY_TOKEN_HEADER`.
  
  The SSH executor attaches each attempt's token to the gateway instead of writing it on the machine, clones from `http://git.<domain>/`, and sends the caller token only through SSH `SendEnv`. Preflight checks the admin API, that sshd accepts the `SendEnv` variables, and access to `git.<domain>`, and reports a gap as a `WorkerCapabilityError` with the new `gateway` capability; it refuses a Codex brain, and a Claude brain unless the gateway has the Anthropic credential.
  
  The SSH layer requires an `HttpClient`, `RemoteAccess` adds `shell`, `RemoteWorker.repositoryUrl` takes the machine, and `sshWorkerAddressesOf(config)` fails at startup with the variable's name if an admin token variable is unset.
- 7882203: Adds an `ssh` worker kind for any Linux machine that the orchestrator connects to over SSH (ADR 0026). In `usine.yaml`, an `ssh` worker takes `destination` (`user@host` or an SSH configuration alias), optional `identity_file` and `port`, and `root`, the directory for `workers/<name>` on the machine.
  
  `WORKER_KINDS` in `@usine/core/worker` adds `"ssh"` with the `SshDestination`, `SshPort`, `SshIdentityFile`, and `WorkerRoot` schemas, `Worker` in `@usine/config/factory` is a union of `LocalWorker`, `ExeDevWorker`, and `SshWorker`, and `@usine/executor/ssh` is a new adapter. Each attempt's token is written next to the worker's checkouts with mode 600 and removed when the attempt ends; all attempts on a worker run as one SSH user and can read each other's tokens (#231).
  
  `@usine/orchestrator/ssh` composes the engine with the SSH executor and exports `sshWorkersOf(config)`. `runtimeLayer` and `operatorObservationLayer` move from `@usine/orchestrator/local` to `@usine/orchestrator/runtime`, and `runtimeLayer(instanceDirectory, instance)` no longer takes local executor options and selects the SSH executor when every worker is `ssh`. The exe.dev adapter's span and log names change to `RemoteExecutor.*` and "remote".
- 34dec09: Adds `OperatorObservation.task(instance, repository, item)` to `@usine/orchestrator/operator`, which returns the `TaskView` of the task that contains the item: its items, lane, runs, and recorded comments and reviews. It covers the project's 500 newest items, fails with `BoardItemNotFoundError` or `BoardProjectNotFoundError`, and is served at `GET /api/projects/:owner/:repository/tasks/:item`, also in setup mode.
  
  The web UI adds the task page at `/projects/<owner>/<name>/tasks/<number>`, with the task's items, runs, pull requests, and comments and reviews. Clicking a board card opens it.
- f060b57: Adds `closedAt` to `RunView` in `@usine/orchestrator/operator`, which the desk's last outcomes use, and `usage` to `BoardTaskView`: a `TaskUsageView` with the task's wall time, tokens, and dollars per billing pool (`TaskPoolUsageView`). A pool's `unpriced` flag marks its `cost` as a lower bound, and `RunUsageReader.read` accepts a run summary as well as a snapshot.
  
  Add the new fields to code that constructs `RunView` or `BoardTaskView`.
- dda5892: `@usine/config/board` exports `isSettledItemState`, true for `issue-closed`, `pr-closed`, and `pr-merged`, which the board projection and the web UI's Done lanes use. `BoardTaskView` adds `updatedAt` and `pullRequest` (`BoardPullRequestView`); add both to code that constructs a `BoardTaskView`.
  
  The web UI adds a tasks list per project at `/projects/<owner>/<name>/tasks`, with each task's current item, state, lane, loops, run count, last run, and pull request, and a **Done** toggle (`?done=1`) for closed and merged tasks. The sidebar shows **Board** and **Tasks** under each project.

### Patch Changes

- 3ed742f: An agent's `[usine:blocked]` report ends the attempt with the new `BlockedFailure` instead of `AgentFailure`, and the loop suppresses the item as after a `QuestionFailure`, so it doesn't open a run on the agent's own blocker comment. Another item change, a non-matching sighting, a retry, or `RunEngine.resolveFailure` lifts the suppression.
  
  Adds `AgentBlockedError` to `@usine/agents/runtime` and `BlockedFailureView` to `@usine/orchestrator/operator`.
- af28e0e: `Operator.detail` caches the token reports of ended attempts in memory until the orchestrator restarts. Each poll from the run page and drawer reads only the running attempt.
- 9464a41: Repository names in `usine.yaml` and loop selectors, and board lane labels, match case-insensitively, as on GitHub. `usine.yaml` rejects repos or selector entries that differ only in case, and lane `label` sources that differ only in case count as one.
- 81c048b: `StepExecutor.execute` takes an `ExecutionSink`: the attempt's channel sink and `checkoutAcquired`, which the executor runs once preparation acquires the checkout. Until then, the engine reconciles a checkout that a restart kept for reattachment: canceling the run records the salvage and removes the checkout, and a failed reattachment reconciles it before the failure is recorded.
- 7db1cae: Fixes an orchestrator restart running the agent again when the attempt's parent had finished but the engine hadn't recorded the outcome. The engine finishes the open attempt with its stored result or failure, and fails it as interrupted only if nothing was stored.
  
  Adds `AttemptRuntime.finished`, `AttemptRuntime.recordResult`, `Executor.outcome`, and `StepExecutor.outcome`, and `Executor.isLive` is true for an attempt whose parent succeeded before its checkout was harvested. In `@usine/durable/testing`, a `StubStorage` task's `state` is a tagged value: `live`, `finished` with `report` and `result`, or `canceled`.
- ebfb373: A deleted or transferred issue that the queued-event recheck finds missing leaves the board's open lanes. `TriggerCondition.recheck` replaces `TriggerCondition.holds` and returns a `TriggerRecheck` from `@usine/engine/trigger-condition`: `matches`, `no-longer-matches`, or `item-gone`.
  
  For the last two, the engine revokes the item's queued events, and for `item-gone` it also calls `ItemProjectionWriter.markGone`. An adapter that can't tell returns `matches`, as it returned `true` before.
- 291d428: At most every 10 minutes per repository, the poll marks deleted or transferred issues as gone, removing their cards from the board's open lanes and revoking their unstarted runs.
- 3ed742f: An open pull request that GitHub no longer has leaves the board's open lanes. The poll calls the new `ItemProjectionWriter.markGone`, which sets `goneAt` on the item's projection until a later poll sees the item again, and the board places a gone item by its closed state; a migration adds `gone_at` to `usine_item_projections`.
- 8a0bcc1: An `if:` that fails to evaluate on an item no longer stops the repository's poll: the failure affects only that loop and item, and the cursor advances. **Needs you** lists `if:` and prompt failures with their loop and item while they last, and the first poll after a restart evaluates failing items again.
- af28e0e: `RunReader.closed({ limit })` returns the `limit` most recently closed runs, newest first, regardless of when they opened. The overview's **Last outcomes** uses it, so it lists a run that opened long ago and closed recently.
- 564449d: An open pull request or failing item that GitHub no longer has no longer stops its repository's poll. The poll logs a warning, drops the item from the cursor, and revokes its unstarted runs; `GitHubPolling.snapshot` fails with `GitHubItemNotFoundError`, exported from `@usine/github/polling`, when the item is missing or GraphQL reports `NOT_FOUND`.
- 8e2da2d: An agent asks the operator a question by starting its final answer with `[usine:question]`. The attempt ends with the new `QuestionFailure`, which never retries automatically, and **Needs you** shows the question; a child's question is passed to the parent as `AgentQuestionError`.
  
  The loop then suppresses the item: the next item state returns the new `Suppressed` submission result and opens no run. Another item change, a non-matching sighting, a retry, or marking the question answered with `RunEngine.resolveFailure` lifts the suppression.
- 4d4c6bd: Pins `@effect/platform-node-shared` to the version of `effect` these packages pin. Fixes `ERR_MODULE_NOT_FOUND` from the Node entry points and the `usine` command when a plain install resolved a release that needs a newer `effect`.
- 5870baf: Rewrites error messages, API errors, CLI output, and web UI text in the Google developer documentation style. Messages name the problem and the fix, use lowercase common nouns, and quote names from configuration, such as `worker "eu-one"`. The startup line in setup mode is now `usine is running in setup mode at …`.
- d0944ca: Expected failures of a `usine` command print one plain message instead of an Effect cause: an invalid `usine.yaml` shows the file, stage, and key, and a failed worker preflight shows the worker, check, and cause. Defects still crash with their full trace.
- 0dac1bd: `usine up` logs a warning with the file, stage, and message for each loop or agent file it left out, and **Needs you** lists each one as a `ConfigFileNeed` (`@usine/orchestrator/operator`).
- 72d0fae: A queued event's trigger recheck gives up after five seconds with a warning, and the event proceeds.
- 8c6a3aa: `/api/overview` and `/api/desk` respond in under 200 ms when polled together on a board of 500 items and five loops, down from over 700 ms each. `MarcbachmannCelLayer` builds each cel-js environment once and caches each expression's check result and parsed form.
  
  `ExpressionEngine` adds `evaluateBooleanEach`, which checks a condition once and evaluates it on many contexts, with failures kept per context; implementations of `ExpressionEngineService` must provide it. `LoopMatches` uses it.
- 3ed742f: The queued-event recheck no longer opens a run for an item that GitHub no longer has. On `GitHubItemNotFoundError`, `TriggerCondition.holds` returns `false` and the item's queued events are revoked; a failed request or a recheck over five seconds still opens the queued event.
- ca2e7a5: If GitHub refuses to mint an attempt's token, the attempt fails with GitHub's reason, without a retry; outages and rate limits are retried.
- 7a5249f: While a worker that a reload removed still runs attempts, its **Worker not configured** entry in **Needs attention** shows how many and offers **Discard leftovers** only after they end. Adds `UnconfiguredWorkerNeed.running` and `RunReader.attemptsByWorker` (`WorkerAttempts.running`).
  
  `RunEngine.discardLeftovers` and `Operator.discardLeftovers` fail with `LeftoversDiscardRejectedError` for a worker that is declared or still runs attempts, and `POST /api/workers/:worker/discard-leftovers` returns 409 with it instead of `{ ok: true }`.
- 3f13b80: `StepExecutor.reserve` takes `worker: Option<WorkerName>`. With a worker, the lease comes only from that worker, and the scheduler serves the reservation before unnamed ones without blocking runs that another worker can take.
  
  `StepExecutor` adds `occupy(worker)`, which takes a slot at once for an attempt already running on the worker, even beyond `max_concurrent_attempts`, and logs a warning in that case.
- f966404: An operator retry of a failed run, plain or edited, fails with `RunRetryBlockedError` (status 409 in the API) while another run of the same loop and item is open.
- ff148e0: Retries a failed exe.dev credential grant renewal every minute until it succeeds, and sizes the grant window independently of `max_attempt_minutes`. The run drawer shows the last salvage failure of a retained worktree, which every startup retries; the recorded failure includes git's stderr and names a stalled push instead of a bare `TimeoutError`.
- 7853f53: A reload can add an SSH worker and reads its gateway's admin token before preflight; an unset token variable refuses the reload. A removed SSH worker leaves after its last attempt.
- d933ab6: Each package writes its `tsc -b` build info under `dist/`, so removing `dist` also removes the incremental state. The build info isn't published.
- 32651fd: Startup skips reconciling attempts recorded on a worker that `usine.yaml` no longer declares, logs one warning per start, and lists each such worker in **Needs you** as an `UnconfiguredWorkerNeed` with its attempt count. Declaring the worker again reconciles them at the next start, and **Discard leftovers** (`POST /api/workers/:worker/discard-leftovers`, `RunEngine.discardLeftovers`) stops tracking them without changing the worker.
  
  Adds `StepExecutor.workers`, `RunReader.attemptsByWorker`, and a `leftovers_discarded_at` column in `usine_attempts`.
- d98bef0: Worker preflight checks the machine's memory against `max_concurrent_attempts`, and `Executor.preflight` takes `maxConcurrentAttempts` as a third argument. Preflight fails with the new `memory` capability below 1.5 GiB per concurrent attempt, or with no swap and more than one concurrent attempt, and warns below 3 GiB per concurrent attempt.
- Updated dependencies [a3a230c]
- Updated dependencies [0fc7e8f]
- Updated dependencies [794a1cf]
- Updated dependencies [3ed742f]
- Updated dependencies [0275eff]
- Updated dependencies [efdcf43]
- Updated dependencies [b36ffc7]
- Updated dependencies [6672585]
- Updated dependencies [9464a41]
- Updated dependencies [9739f3a]
- Updated dependencies [425e240]
- Updated dependencies [d062b4d]
- Updated dependencies [af28e0e]
- Updated dependencies [ca2e7a5]
- Updated dependencies [7a6d96f]
- Updated dependencies [b928d0d]
- Updated dependencies [499dd2c]
- Updated dependencies [e518906]
- Updated dependencies [759db71]
- Updated dependencies [8292038]
- Updated dependencies [0799f4f]
- Updated dependencies [14c2d3c]
- Updated dependencies [d3942c0]
- Updated dependencies [d039c91]
- Updated dependencies [0799f4f]
- Updated dependencies [81c048b]
- Updated dependencies [31137ed]
- Updated dependencies [af28e0e]
- Updated dependencies [7db1cae]
- Updated dependencies [425e240]
- Updated dependencies [66f6b0b]
- Updated dependencies [eedf20c]
- Updated dependencies [ca2e7a5]
- Updated dependencies [ebfb373]
- Updated dependencies [3ed742f]
- Updated dependencies [a55d12d]
- Updated dependencies [b49ed35]
- Updated dependencies [81c048b]
- Updated dependencies [af28e0e]
- Updated dependencies [23e8f15]
- Updated dependencies [91e2b70]
- Updated dependencies [291d428]
- Updated dependencies [564449d]
- Updated dependencies [32cf39b]
- Updated dependencies [291d428]
- Updated dependencies [75a4fcf]
- Updated dependencies [990612d]
- Updated dependencies [8e2da2d]
- Updated dependencies [01306e6]
- Updated dependencies [e518906]
- Updated dependencies [7078fa8]
- Updated dependencies [4d4c6bd]
- Updated dependencies [5870baf]
- Updated dependencies [562ba5f]
- Updated dependencies [0dac1bd]
- Updated dependencies [8c6a3aa]
- Updated dependencies [99164fa]
- Updated dependencies [3f13b80]
- Updated dependencies [b601259]
- Updated dependencies [3088f0e]
- Updated dependencies [6d70b40]
- Updated dependencies [2729e91]
- Updated dependencies [81c048b]
- Updated dependencies [ebfb373]
- Updated dependencies [a999ca0]
- Updated dependencies [7a5249f]
- Updated dependencies [2fc760a]
- Updated dependencies [d799713]
- Updated dependencies [3f13b80]
- Updated dependencies [42720dd]
- Updated dependencies [c604a43]
- Updated dependencies [f966404]
- Updated dependencies [42780b5]
- Updated dependencies [e5d9483]
- Updated dependencies [e5d9483]
- Updated dependencies [e5d9483]
- Updated dependencies [e5d9483]
- Updated dependencies [cba7d35]
- Updated dependencies [36788c2]
- Updated dependencies [f060b57]
- Updated dependencies [8f43ed7]
- Updated dependencies [6764fa7]
- Updated dependencies [ec5c4d4]
- Updated dependencies [b99cdc8]
- Updated dependencies [cef956c]
- Updated dependencies [466e711]
- Updated dependencies [1877119]
- Updated dependencies [ff148e0]
- Updated dependencies [7b157ff]
- Updated dependencies [7882203]
- Updated dependencies [7853f53]
- Updated dependencies [ba8e26f]
- Updated dependencies [761099a]
- Updated dependencies [dda5892]
- Updated dependencies [6714868]
- Updated dependencies [d933ab6]
- Updated dependencies [32651fd]
- Updated dependencies [a3a230c]
- Updated dependencies [10ab5af]
- Updated dependencies [d3942c0]
- Updated dependencies [fcd3671]
- Updated dependencies [425e240]
- Updated dependencies [d98bef0]
- Updated dependencies [8665053]
  - @usine/config@0.3.0
  - @usine/core@0.4.0
  - @usine/durable@0.1.0
  - @usine/executor@0.3.0
  - @usine/engine@0.4.0
  - @usine/expression@0.3.0
  - @usine/github@0.2.0

## 0.2.1

### Patch Changes

- 5828a95: Persists Claude and Codex child sessions, and the run drawer shows copyable resume commands. Protocol v6 needs the orchestrator and run host upgraded together; v3 to v5 transcripts stay readable.
- 8b9d544: Adds operator takeover, session pause and resume, and edit-and-retry (protocol v5). A message to a child holds its result until release, holds pause the elapsed-time limit, and v3 and v4 transcripts stay readable.
- Updated dependencies [5828a95]
- Updated dependencies [8b9d544]
  - @usine/core@0.3.0
  - @usine/engine@0.3.0
  - @usine/executor@0.2.1
  - @usine/run-host@0.3.0
  - @usine/config@0.2.1
  - @usine/github@0.1.2

## 0.2.0

### Minor Changes

- 3f80f88: Applies `settings.max_children` as a child-session budget per attempt; an excess spawn fails without a retry (protocol v4). v3 transcripts stay readable.
- a36f46e: Adds `max_cycles` (default 3 per loop), a per-item cycle budget with an ask when it's used up and a reset in the UI and API. Agents that share a GitHub App identity review with comments and outcome labels.
- f42d393: Publishes the operator HTTP contract at `@usine/orchestrator/operator/http`; URLs, responses, and operator actions don't change.
- 333eacd: Adds `settings.parent_effort` in `usine.yaml` and `parent_effort` in agent files for the Pi parent's reasoning effort, which defaults to the child's. A parent model that can't run it fails with `UnsupportedEffortError`.
- 57a374f: Preflight checks harness executables and logins on local and exe.dev workers, and Codex requires codex-cli 0.144.0 with ChatGPT authentication. Capability gaps need operator action; incomplete checks are retried.

### Patch Changes

- 162b323: Records executor defects as non-retryable attempt failures with safe operator messages, and matches task relationships by canonical PR paths.
- b9e38a7: Moves expression schemas, environment descriptors, and typed errors from `/model` to `@usine/expression/expression-engine`; update your imports. GitHub contracts are reorganized without changing public entry points.
- 485f244: Starts PR-triggered attempts at the event's exact head commit.
- 354e598: Creates declared GitHub labels before polling and warns when board lanes or loop triggers use undeclared labels. Label names allow at most 50 characters and no surrounding whitespace.
- 7cf4887: Board moves refresh from GitHub and evaluate their loops at once instead of at the next poll, and moved cards stay in their destination through stale refreshes.
- dd81b60: Proposed board lanes are read-only. To enable moves, configure a lane map in `usine.yaml`; moves exchange only its labels.
- e7adbd8: Derives operator actions from the run lifecycle rules.
- b628897: Groups linked issue and PR items into board tasks with their run history and run and attempt counts.
- Updated dependencies [3f80f88]
- Updated dependencies [162b323]
- Updated dependencies [388e59d]
- Updated dependencies [3db806c]
- Updated dependencies [5c47dc2]
- Updated dependencies [a36f46e]
- Updated dependencies [410607d]
- Updated dependencies [b9e38a7]
- Updated dependencies [83edd04]
- Updated dependencies [333eacd]
- Updated dependencies [354e598]
- Updated dependencies [bd45cf4]
- Updated dependencies [7cf4887]
- Updated dependencies [7dc019e]
- Updated dependencies [e7adbd8]
- Updated dependencies [b628897]
- Updated dependencies [4c97cae]
- Updated dependencies [57a374f]
  - @usine/config@0.2.0
  - @usine/core@0.2.0
  - @usine/engine@0.2.0
  - @usine/executor@0.2.0
  - @usine/run-host@0.2.0
  - @usine/expression@0.2.0
  - @usine/github@0.1.1

## 0.1.0

### Minor Changes

- da13037: Runs attempts through an in-process Pi parent with the usine subagents extension and a headless Claude Code child, and streams typed session events over protocol v2.
- 16e7212: Adds per-repository board lane maps, item and label projections from polling, live run data on board cards, quarantined item diagnostics, and lane label moves through the operator API.
- 27004c2: Adds the exe.dev worker adapter, with time-boxed GitHub integration grants, cached remote worktrees, capability preflight, and idempotent cleanup.
- 24eef02: Adds CLI port overrides, help and version output, and occupied-port diagnostics to `usine up`. The operator API hides infrastructure causes and limits transcript reads, and the drawer loads more than 500 rows.
- ae86c6c: Adds `usine up` with a local UI that lists open and recent runs with their transcripts and offers approve, retry, cancel, pause, and unpause. Loop pause state persists in the runtime database.
- 6e61cbf: Adds the local worker runtime: scheduling, isolated Git worktrees, per-attempt credentials, durable transcripts, structured results, and cancellation.
- 1a9669d: Polls GitHub with conditional REST requests, stores trigger cursors in the run database, and turns matching loop state into durable events.
- 05937b8: Adds schedule triggers with IANA time zones, one tick per repository, and catch-up of the latest missed tick.

### Patch Changes

- Updated dependencies [da13037]
- Updated dependencies [16e7212]
- Updated dependencies [a8d8df4]
- Updated dependencies [95b26af]
- Updated dependencies [27004c2]
- Updated dependencies [24eef02]
- Updated dependencies [57d383b]
- Updated dependencies [fb24c80]
- Updated dependencies [ae86c6c]
- Updated dependencies [6e61cbf]
- Updated dependencies [1a9669d]
- Updated dependencies [bc17c21]
- Updated dependencies [7bd5cdb]
- Updated dependencies [3041f9d]
  - @usine/config@0.1.0
  - @usine/core@0.1.0
  - @usine/engine@0.1.0
  - @usine/executor@0.1.0
  - @usine/run-host@0.1.0
  - @usine/github@0.1.0
  - @usine/expression@0.1.0

## 0.0.1

### Patch Changes

- 781b664: First publish of the nine usine blocks. `@usine/core` contains the event, run, step, and attempt domain model, the run state machine, and the attempt failure kinds.
