# @usine/server

## 0.11.0

### Minor Changes

- 3b170af: usine keeps a log of what the factory does: runs and their attempts, checks, label changes, board moves, issues and pull requests, and loop pauses, each with who caused it. `GET /api/activity` reads it page by page, with filters for the category, project, item, run, and failures, and MCP clients and the supervisor get it as the `activity` tool. An entry is kept for 90 days, and an upgrade fills the log from the runs, approvals, board moves, and merges that the database already has. The change stream announces each entry with the new kind `activity-entry`; a client built before it treats the kind as unknown and reads everything again. `GET /api/projects/:project/checks/:repository/:head` reads the single checks of a commit from GitHub. `@usine/core/activity`, `@usine/engine/activity`, and `@usine/api/activity` are new, `ItemActivity` in `@usine/engine/item-projection` turns the change of an item into entries, `BoardMoveRecord` has `movedBy`, `writer`, and `answer`, `BoardMoves.record` returns the ID of the move for the new `BoardMoves.answer`, which also adds the entry of an accepted move, `LoopLabelRecord` has `state`, and `GitHubChecks` has `all`.
- 5c4e320: The web and desktop apps warn when no connected worker offers an agent's model. A mark follows the model in the agents list, and the agent's page shows the sentence, such as "No connected worker offers claude-opus-5-6. Checked: local, eu-1." In the configuration views, an agent's `modelWarnings` has a `usine.agent_model_not_offered` message for its model and one for its `decision` model. The server compares each model with the lists that unpaused workers returned in their last preflight. Each worker preflight also reads the models of the provider that a `decision` model uses, and a failure to read them doesn't refuse a save. The warning never prevents a save, and it clears on the next read after a worker lists the model. Only instance admins get it, because it names workers.
- b26993c: The operator API answers every refusal and failure with `{ code, data, message }` instead of `{ error, message }`: `code` names the error, such as `run.operation_rejected` or `code_host.rate_limited`, `data` holds the values that the sentence names, and `message` is the English sentence, as Markdown, that the code's entry in the new message catalog builds from `data`. Text from outside usine, such as GitHub's answer, is quoted in a `detail` field. `code_host.response_invalid` quotes usine's own description of a GitHub answer that it can't read, and logs GitHub's text, except for the files of a pull request, whose answer quotes it. `configuration.load_failed` quotes the loader's diagnostic in `detail`. `configuration.restart_required` says that the change wasn't saved and that the running configuration is unchanged, and the configuration editor lists its `fields` under the refusal. `@usine/api/errors` has one class per code, built with `ApiError(code, status, fields)`, and `isApiError(error, code)`; `OperatorHttpError`, `MergeRefusedRefusal` and the configuration refusals' `error` field are gone, and `mergePullRequest` refuses with the `merge.*` code itself. Each operator endpoint declares the codes that it answers, and its description in the OpenAPI document and in the MCP tools names those codes, and the middleware declares `access.denied`, `request.invalid`, `auth.unauthenticated` and `auth.cross_site_request`, which the OpenAPI document lists per operation. `@usine/api/messages` holds `catalog`, the core's catalog of the API error codes, the codes of the needs' and GitHub access problems' notices and the failures that the core reports about plugins, with `coreNamespaces`, `renderCore`, `apiError` and `mergeRefusalReason`. The cross-site refusal of every route is `auth.cross_site_request`. An MCP tool's error text starts with `HTTP <status> <code>: <message>`. `usine status` prints the notices of GitHub access problems that the instance wrote, and the code of an error.
  
  The sign-in, member, token, setup and provider routes answer the same `{ code, data, message }` body, with codes in the `auth`, `setup` and `provider` namespaces, such as `auth.link_invalid`, `auth.last_admin`, `auth.scopes_exceeded`, `setup.app_in_environment` and `provider.request_failed`, and each of their endpoints declares the codes that it answers. Their middleware declares the four shared codes, and `access.denied` gains the reasons `operator_api_only`, `local`, `setup_incomplete`, `browser_session_required` and `personal_identity`, so the refusal of a supervisor credential outside the operator API, of a route that only the local admin token calls, of the setup session outside setup, and of a member whom a personal identity keeps from signing in is `access.denied` too. `AuthError`, its `AuthenticationError` body and `authenticationErrors` are gone from `@usine/api/auth`, and `@usine/api/errors` exports `authErrors`, `setupErrors` and `providerErrors`. A token that doesn't exist is `auth.token_not_found` with HTTP 404 instead of 403. `usine sign-in`, `usine providers` and the other commands that call these routes print the sentence of the refusal.
- b26993c: `@usine/api` publishes its contract as two files in its npm tarball: `openapi.json`, the OpenAPI document of the API, whose `info.version` is the package's version, and `messages/en.json`, the core's message catalog, where each code has its ICU MessageFormat `message`, its `title` when a notice uses it, and the JSON Schema of its `data`. `@usine/api/openapi` builds the document with `operatorOpenApi(version)`, and `@usine/api/permissions` holds the permission of every operation, which move from the server and from `@usine/orchestrator/operator/http`; `@usine/api/catalog` exports `MessageCatalogJson` and `messageCatalogJson`. A running instance serves `GET /api/catalog/messages` (permission `read`), in the new `catalog` group: the same format, with the codes of the core and of every loaded plugin. `GET /api/openapi.json` serves the document at the version of the `@usine/api` that the instance runs with. The repository no longer commits the OpenAPI document: CI compares the packed files with those of the latest `@usine/api` on npm, and fails when they differ without a minor bump of `@usine/api` in the pending changesets.
- b26993c: The desktop app, `usine sign-in`, and `usine provider` can connect to different releases with the same 0.x API contract, including different `next` builds. `GET /api/versions` returns a `contract` fingerprint that clients send in `X-Usine-Api-Version`. Incompatible requests receive HTTP 426 `api.version_mismatch`. The desktop app indicates whether to update the app or upgrade the instance. The bundled web UI still checks the exact release and prompts you to reload after an upgrade. Lifecycle commands and `usine mcp` omit the header so they can work across upgrades.
- aed3801: Members can archive supervisor conversations and filter their lists in the web UI and the desktop app. **Archive** in the menu of a conversation takes it out of that member's lists and marks it read. The conversation returns when someone posts a message or a later turn fails, or when the member selects **Unarchive**. A filter button lists only unread conversations, only archived ones, or those of the instance or one project. In the desktop app, you can bind keys to the commands `conversation.archive`, `conversation.unarchive`, `conversation.toggle-filter`, and `conversation.filter-project`. The API adds `POST` and `DELETE /api/conversations/:conversation/archive`, and `GET /api/conversations` returns `archived` for each conversation. In `@usine/orchestrator`, `ConversationStore` requires `archive` and `unarchive`, and `ConversationSummary` requires `archived`.
- d240734: Put the `/tmp` of an SSH attempt container on the worker's disk, under the worker's `root`, instead of in memory. Repository copies and build output in `/tmp` no longer use up the container's memory limit or fail at 2,048 MiB, and usine removes the directory with the container. Preflight reports a `container` error if programs can't run from that filesystem because it's mounted with `noexec`, and fails if Docker can't mount an overlay on it. `container.tmpfs_size_mib` now sets the size of `/dev/shm` only, and `container.shm_size_mib` overrides it when both are set.
- 94fdae5: A loop's `backfill` says whether it handles the items that last changed before it became subscribed: when it was created, its trigger changed, or it was resumed. With `backfill: false`, the loop skips those items until they change again. Each stream declares the default; `github.issue` and `github.pr` default to `true`, so GitHub loops behave as before, and setting or changing `backfill` on a GitHub loop makes usine read its repositories again.
- 905f42e: Each object that the operator API returns says what the caller may do with it now, in `can`: one entry per operation, allowed, or refused with a `Message` (a code, its data, and a sentence) that says why. A refused permission comes before a refused state. Runs replace `canApprove`, `canRetry`, `canResolveFailure`, `canApplyCiLabels`, `canCancel`, and `canRunAgain` with `can` entries for every run operation, and add `failureUnresolved`. Board cards carry `move`, stalled items the action that unblocks them, needs their dismissal and the operations of their buttons, loops `pause` and `unpause`, workers `runPreflight`, projects the configuration entities the member may create there and whether they may talk to the supervisor, and `GET /api/auth/session` the instance's `can` and the `grantable` grants of a token. `mergeCheck` answers `{ pullRequest, head, method, can: { merge } }`: it refuses a member without maintain with `access.denied` before it reads GitHub, and otherwise with one `merge.*` code per refusal or `merge.no_method`; `mergePullRequest` refuses with `MergeRefused` and the same code. A member's change stream sends a reset when their permissions change. A configuration entity's and a revision's entries follow the rule that the editor checks when it saves: a project's maintainer may change only its lanes, and creating or deleting a project needs instance admin. `GET /api/auth/session` becomes stale on a configuration change. `@usine/core` adds `@usine/core/message`, `@usine/core/can`, and `@usine/core/display` (`Notice`, `OpenAction`, `Field`), and `RunState.operatorActions` names its keys by operation. `boardTaskRuns` moves to `@usine/api/board`.
- b26993c: Every reason that a refused `can` entry gives now has an entry in the core's catalog in `@usine/api/messages`, and its `message` is the sentence that the entry renders from its `data`. `coreMessage(code, data)` builds such a `Message`. `access.denied` has one data shape for the API error and the `can` reason: `reason`, `permission`, `operation`, `scope` (`project`, `instance`, or `any`) and `project`, instead of the reason's `needs` and `project`; the operator policy names the project of a route that has one. `accessDenied(permission, scope, operation)` and `operationNotGranted(operation, permission)` of `@usine/orchestrator/operator` take the operation and the permission. `auth.member_required` names its `action`, and is the reason of an operation button for a credential without a member: "Sign in as a member to run this operation.", and `usine.worker_attempts_running` names what waits for the attempts.
- 09cbd14: Instance admins can send `POST /api/upgrade/check` (`operator.checkUpgrade`) to refresh the available release in Settings and `GET /api/upgrade` before the next scheduled check. The request returns the updated status without starting an installation.
- 2102e22: `usine computer check` prints what usine finds about Claude Code and Codex on this computer as one line of JSON, without an instance, with whether each agent can run and the path of its program. `usine computer sign-in claude|codex` starts the sign-in of that agent with the binary that usine runs. `usine computer <instance-url> --report` writes each change of its connection, the number of its open turns, and the reason that it ends to standard output, as one JSON object per line. A path from `--claude` or `--codex` without a program is now an error, instead of running another one from `PATH`, and a program that can't start no longer falls back to `PATH` either. With such a path, the command also refuses a data folder that `PATH` can't name, because its path contains `:`, or `;` on Windows. The instance refuses a computer that you removed, so it returns only under a new `--id`.
- 67b375c: `usine computer <instance-url>` runs your supervisor turns on your own computer, with the Claude Code or Codex sign-in that you use there. The instance keeps the conversation, runs the tools, and asks for the same permissions. On your computer, Claude Code reads only the conversation's folder. Codex can't write files or reach the network, but it can read any file that you can read, and everyone who can read the conversation sees the answer. Neither uses an API key from your shell, or the settings, hooks, rules, and MCP servers that you configured for it. Only a browser session or a token with all of your access can run a turn on your computer, or rename, check, or remove it.
  
  A turn for a computer that isn't connected, or that already runs 16 turns, waits until the computer takes it or a member moves the turn to the instance. The web UI and the desktop app show the turns that wait for a computer, with **Cancel turn**, and when a usage limit resets.
- 905f42e: The configuration editor asks the server to read, check, and write its drafts. `POST /api/configuration/entities/:kind/:identifier/draft` reads a draft as text or form JSON without storing it and returns it in both forms with the problems of its schema, and `GET /api/configuration/templates/:kind/:identifier` returns the draft that a new entity starts from. `GET /api/configuration/capabilities` adds the entity kinds that have a form, the worker kinds, and the providers that take an API key. `GET /api/configuration/revisions/:number` returns each change's text, and its `project` query parameter keeps the changes to that project. In the web UI, a save is one request whose refusal shows each problem at its field, and every form shows the problems of its draft as the person types. `@usine/config` adds `formatConfigurationForm`, `checkConfigurationDraft`, and `parseConfigurationDraft`, and `@usine/api/configuration` adds `ConfigurationDraft`, `ConfigurationDraftView`, `ConfigurationCapabilitiesView`, `ConfigurationRevisionDetailView`, and `FlowLoopJson`.
- fae950b: `mergePullRequest` takes an optional `method`, the merge method that you confirmed. When usine would merge with another method, for example because the repository's settings changed after `mergeCheck`, it refuses with `409` and `merge.method_changed`, whose data names the `expected` and the `actual` method, before it asks GitHub to merge. Without `method`, usine merges with its own choice. `@usine/core/merge` adds the `MethodChanged` refusal.
- 5658c02: An agent that continues after a server restart is told what it lost: "The server restarted. Your background commands stopped and `/tmp` is empty." Outside a container, where `/tmp` stays, the message names only the background commands. Such a continuation doesn't count toward the limit of three continuations within ten minutes, so an attempt survives any number of restarts. The transcript shows **Server restarted** where the conversation continues, from the new optional key `serverRestarted` of `SessionStarted`.
- 93a9fa8: Supervisor conversations show a **Context** gauge in the message box. The conversation API includes `usage.context` when the harness reports the latest request's input tokens and the model's full context window.
- 026a1a1: Conversations shows the latest reasoning line while the supervisor works. Expand a group to read the reasoning alongside the tool calls. Summaries name usine operations and their targets, and the controls for expanding groups are easier to tap in conversations and run transcripts.
- 0c1a953: `GET /api/conversations/unread` returns the member’s unread count across readable scopes. `Conversations` and `ConversationStore` expose `unreadCount`. The web header reads this count without loading the inbox list. When you return to a tab or window, the header and open inbox refresh to show which conversations you’ve read.
- 6ea04e5: Project operators can create GitHub issues from the board, the CLI, or the supervisor. Choose a writable lane to apply its labels and trigger matching loops in one request. The supervisor shows the full issue for one-time approval and links to the published issue.
- a8cc027: **Needs attention** in the desktop app shows the title, message, and buttons that the server supplies for every entry, as the web app does. An approval also shows the number and title of its issue or pull request. **Stalled** and the stalled cards on the board show the server's one action. A button that the member can't use is disabled, with the reason as its tooltip, instead of failing after a click: this covers **Apply CI labels** and **Pick** on a failed run, and **Resume** and **Reset cycle budget** on a stalled item. **Discard leftovers** asks for confirmation before it deletes anything, on **Overview**, in the notification tray, and under **Removed workers**, which now keeps a worker until its leftovers are discarded instead of only while it runs attempts. A failed run's entry lists each action once, and a used-up cycle budget counts its refunded runs. **Run again** on a stalled item no longer opens the new run. A desktop shortcut that runs `need.operate` with `usine.apply_ci_labels`, `usine.pick_outcome` or `usine.discard_leftovers` stops working; use `need.apply-ci-labels`, `need.pick-outcome` or `need.discard-leftovers` instead. In the operator API, the notice of a `RunFailureNeed` has a `usine.retry` action for a member who may retry the run, so the web app shows **Retry** on the entry too. Both apps say **Nothing needs attention** when the list is empty.
- 71e5f3d: In the desktop app, comments on the lines of a pull request diff now wait until you send them. Press **Enter** to add a comment and **Command+Enter** or **Ctrl+Enter** to send all of them, in one message for each destination. A comment can go to the supervisor or, as guidance, to a run that works on the task. Comments follow their lines after new commits, and unsent comments stay on your computer, for each instance and member, when the app closes. The new `diff.*` commands can have your own keyboard shortcuts.
- ba7a2d3: Native desktop installers now bundle a pinned Node.js runtime and matching `@usine/server` for zero-setup local instances, ship signed Linux (`x64` and `arm64`) releases and installer scripts alongside Homebrew cask fixes, style the loopback browser auth return page to match the web auth pages, and refine first-launch onboarding, direction-aware version-mismatch guidance, and narrow-window layouts.
- 9ad9679: Customize the desktop app in JavaScript. `init.js` in the app's configuration folder adds commands, keyboard shortcuts, and status bar entries, and saving the file applies it. A plugin is a folder in `plugins/` with a `plugin.json` that does the same and that you can share. **Desktop plugins…** in the account menu lists the scripts with their errors and logs, and turns each one off or on. In the command palette, **Reveal init.js in Finder** creates an example to start from. `usine-rune --no-plugins` starts without scripts, and `--plugin-dir <folder>` adds one plugin for that launch.
- 2102e22: The desktop app runs your conversations with the supervisor on your computer. On a remote connection, **Settings…** has a **Supervisor** section with the switch **Run my conversations on this computer**, which keeps `usine computer` running while the app is open. The app asks before it quits during a conversation, also when closing its window quits it. The section shows the state of the connection and whether Claude Code and Codex are installed, current, and signed in, and helps you fix what's missing. It also has the computer's name, the path of each agent, the default agent, model, and effort, and the list of your computers. The message box has the same **Runs on** control as the web UI, and conversations have the same lines and buttons for an answer that waits for a computer, lost its connection, or reached a usage limit. The sidebar and the status bar show the conversations that run. Each action is a command for the palette, `keymap`, and scripts. The `layout` entry `supervisor` under `app_settings` places the section.
- 037f121: In the desktop app, you can attach files to supervisor messages, preview images, and save attachments. Conversations show live reasoning, operation targets, token usage, reported costs, and context usage when available. The unread count refreshes when you return to the window.
- f031f13: In the desktop app, you can manage supervisor event rules, review their history, set standing instructions and a daily event turn limit, and choose exclusive or shared item access for issue and pull request loops. Saving instance settings preserves the daily limit and maximum factory depth. Tasks and references show Pending and name the blocking loop when another run holds the item.
- b26993c: `@usine/core/display` completes the display blocks that every client draws without knowing the kind. `OperationAction` is a button that calls a declared operation with its `operation`, `parameters` and `repository`, asks first when `confirm` is set, and carries the `can` of the member who read it; `Action` is either it or an `OpenAction`, so a notice's `actions` in the operator API can hold both. `Entry` is one line of what happened: a label, an optional summary and link, and the state `done` or `failed`. A `Secret` field input now carries `set`, whether a value is set, and never the value.
  
  The web UI draws each block with one generic component: a notice with the icon and colour of its severity and its sentence rendered as Markdown that shows raw HTML as text, an action button for either form of action, a form for a list of fields, and a line for an entry. In **Needs attention**, an entry without a layout of its own shows its sentence as plain text, and **Explanation** in its menu shows the whole notice.
- fd9827e: usine sends the effort of an agent, a decision brain, or the supervisor to its harness as written. An effort is any text of 1 to 64 characters, so a level that a new harness version adds works without a usine upgrade, and an agent's effort that the harness refuses fails the attempt with the harness's own message, without a retry. If the harness refuses the effort of a decision brain, the attempt completes with the child's report, as for any other failed decision. `off` still turns thinking off for Claude Code. The web and desktop forms accept any effort and suggest the usual ones. Earlier versions translated some efforts, so the first start replaces the stored ones with the value that the harness received, in one configuration revision: `minimal` becomes `low` for Claude Code, and `off` becomes `none` for Codex and OpenCode, in agents, decision brains, and `settings.supervisor`. An import of a configuration folder makes the same replacements. In the packages, `Effort` is a branded string schema, a request that Codex or OpenCode refuses fails with the new `HarnessRefusedError`, `EFFORTS` and `UnsupportedEffortError` are removed, and `efforts` in `GET /api/configuration/capabilities` is a list of suggestions typed as strings.
- 94fdae5: The issue and pull request streams are named `github.issue` and `github.pr`. Loop files and stored loops that use `on: issue` or `on: pr` still load, and usine writes the new name the next time it saves the loop. A loop on a stream that isn't registered is quarantined with a problem at `trigger.on`, and a trigger key that its stream doesn't declare, such as `cron` on a `github.issue` loop, fails validation at that key.
- b3cdd02: Serve the web UI from a matching package or a separate same-site host, or run the API alone. Configure the listen address and public UI URL at launch. Native clients can complete setup and sign in through browser approval with a verified return. Device tokens support narrower permissions, expiry and self-revocation. The API exports web routes and desktop addresses, configuration accepts app origins, and check runs use the public UI URL when available.
- 94fdae5: The loop editor reads the streams from `GET /api/configuration/capabilities`, which now lists each registered stream with its label, settings, flags, and CEL environment. The stream list, a stream's setting fields and their defaults, the label fields, the check run field, the payload fields that CEL completion offers, and the Flow view's split between item loops and schedule loops all come from there, so a stream that the server registers appears in the editor. Streams show by their labels, such as **Issue** and **Pull request**. The loop views in the operator API carry a trigger's `settings` in place of `cron` and `timeZone`, and its `backfill` when the loop sets one.
- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.
- 905f42e: Every need on `/api/overview` arrives complete: `attention` is the key that a dismissal records, `projects` lists the projects that it affects among those the reader can read, and `notice` carries its code, data, severity, title, sentence, and the buttons that open its fix, so a client draws a need of any kind without its own copy. The server writes the text of each need kind, and a GitHub token entry, a GitHub access entry whose problem names no repository, and failing access checks affect every project, so for an instance admin every project shows that it needs you while one lasts. A project's status counts only the needs that the reader receives. `GET /api/github/access`, `POST /api/github/access/check`, and setup answer each access problem as `{ problem, notice }` (`AccessProblemEntry` in `@usine/api/github`). After a dismissal, Needs attention moves the entry at once and the project badges follow the next overview read. `FIX_GITHUB_ACCESS_GUIDE` moves from `@usine/github/diagnosis` to `@usine/core/github-identity`.
- b26993c: Four kinds of the operator API can grow within a major version: needs, run states, changes, and harnesses. `@usine/api/open-union` exports `openUnion`, a tagged union whose last member matches any tag that its known members don't have. `NeedView`, a run's `RunStateView`, and the `ChangeTargetView` of a change notice are open unions, so a client decodes a member that it was built without to `{ _tag: "Unknown", tag, ...common }` (`{ kind: "Unknown", tag, id }` for a change) instead of failing the whole response: a need keeps `id`, `attention`, `projects`, `notice`, and the dismissal entries of its `can`; a run state keeps `label`; a change keeps `id`. An unknown member drops its other fields and encodes back to its wire tag, and every other union stays closed. `KnownNeedView` and `KnownRunStateView` are the closed unions that the server builds. A harness is already a kebab-case string.
  
  A run's `state` in the operator API, and the `state` of a card's `loopStates`, is now an object, `{ _tag, label }`, instead of the tag alone: `label` is the state's sentence, from the new `run.state.*` entries of the core's catalog, with the state's data, such as "Handed off to shop/fix-ci" or "Canceled: a push replaced the head". `isStale` and `isStaleAfter` make every read stale except the `"never"` ones on a change of an unknown kind, as on a reset. `isOpenTag` of `@usine/core/run` accepts any string.
  
  The web UI draws a need of an unknown kind under **Other** from its notice, with its buttons and its dismissal; shows an unknown run state's sentence, counts a run in an unknown state as open until it has closed, so its Board card keeps its run line, and offers only the actions of the run's `can` that it knows; and reads every view again on a change of an unknown kind. `usine status` reads a run's state as the tag of the object, or as the tag alone from an instance at an earlier version.
- b26993c: `POST /api/operations/:operation` (`@usine/api/operations`, the `operations` group of `OperatorApi`) calls an operation of a loaded plugin, or one of the core's operations under `usine`, with the `parameters` and `repository` of its `OperationAction`, and answers a message: `operation.completed` for an operation of the core, `operation.cycle_budget_reset` with the replayed CI fix events and their count for `usine.reset_cycle_budget`, or a code of the plugin's catalog. It answers `operation.unknown` (404), `operation.parameters_invalid` (400), `operation.in_progress` (409) for a call with the same parameters while one runs, `plugin.not_running` (503), and `plugin.operation_failed` (502), and passes an operation's own refusal on as 409 with its code, data, and sentence (`OperationRefused`), such as `run.cycle_blocked` with the opened ask's `askId` when `usine.run_again` opens no run because the item's cycle budget is used up. The caller needs the operation's permission on its scope; a supervisor turn and a credential without a member can't call it, and a device token with an operation ceiling needs `operations.callOperation` and, for an operation of the core, the ID of its typed endpoint, such as `operator.retry`. A plugin's operation has 30 seconds to answer; the core's operations have no time limit, as their typed endpoints have none. The core's eleven operations, from `usine.approve` to `usine.discard_leftovers`, each call the same function as their typed endpoint after the same right check, and refuse with the same code. Each need of the table gets their buttons first in its notice, and `StalledItemView` gets `action`, the button that unblocks the item, or null. `PluginOperations.call` refuses with the new `operation.*` codes instead of `plugin.operation_unknown`, `plugin.operation_repository_unknown`, and `plugin.operation_invalid_parameters`, decodes the parameters before it checks the right, and runs one call with the same operation, parameters, and repository at a time; `register` takes no catalog, because the core's operations take their labels from the core's catalog. The web UI draws each of these buttons, in Needs attention, on the Overview's stalled items, and on Board cards, from its block and calls it through the route: it shows the outcome's sentence in a toast and a refusal's sentence beside the button, and shows a button that the member may not use disabled with its reason instead of hiding it. After an outcome, it removes the run's entries from Needs attention and reads the views again without waiting for a change notice; the button stays disabled from the click until that read ends. A call on a run is that run's pending action, so the run's other buttons, such as **Cancel run** in the entry's menu or **Approve** in the entry while the run drawer approves, are disabled until it ends. **Discard leftovers** asks for confirmation in a dialog, **Check GitHub access again** replaces the entry menu's **Check again**, and a run failure's outcomes read **Pick \<outcome\>**.
  
  A device token gains `pluginOperations`, the loaded plugins' operations that it may call, empty by default: `POST /api/tokens` and `PUT /api/tokens/:id/scopes` take it, `GET /api/tokens` and `GET /api/auth/session` show it, and a listed name admits the operation through the operations route. The list binds every device token, with or without an operation ceiling, while a browser session may call any operation that its permissions allow. A device token can't give another token a plugin operation that it doesn't list itself, or edit a token whose list holds one (`auth.operations_exceeded`). A token can list an operation only when a loaded plugin declares it (otherwise `auth.unknown_plugin_operations`, 400) and its member holds its permission in some scope (otherwise `auth.plugin_operations_exceeded`, 403); the core's `usine.*` operations are never listed, and a name listed already stays when its plugin is gone, admitting nothing. `GET /api/operations` lists the loaded plugins' operations with their labels and the JSON Schema of their parameters, and the web UI's **Tokens** page shows each token's plugin operations and lets a member pick them. The MCP tool `callOperation` (`{operation, parameters, repository}`) is offered to a token that lists plugin operations, describes each with its label and parameters, and refuses any other operation with `operation.not_listed` (403) before it calls the route. A supervisor turn's toolkit offers `callOperation` with every loaded plugin operation that needs more than `read`, or, for a message posted with a device token, with those of them that the token lists: a call becomes a permission request showing the operation's label, parameters, and repository, with the permission and scope of its descriptor; `always` is refused with `conversation.not_grantable`, and `once` runs it as the member who answered. `PluginOperations` gains `loaded` and `resolve`. A plugin's `Operation` repair of a source failure becomes an `OperationAction` with its descriptor's label and `confirm`, the failure's repository, and each reader's `can`; a repair whose operation runs on a repository gets no button on a failure that names none. An unavailable GitHub token's entry has no **Check GitHub access again** button, because it exists only without a GitHub App, which the check refuses. `operation.completed` carries the operation's `label` and reads "Done: \<label\>.".
- 1736da4: Loops can give agents plugin tools through `tools`, restrict each tool with `with`, and set a per-attempt `tool_budget`. Handlers use the plugin’s credentials on the server. The run page shows actions alongside loop effects. Failed actions appear in Needs attention without a retry option.
- 586f618: `usine up` loads the bundled plugins (`github` and `schedule`) and the plugins that the instance declares under `plugins:` through the same loader. A declared package must be listed in the instance's `package.json` and installed in its `node_modules`. Before any plugin code runs, the loader refuses a plugin whose peer range on `@usine/plugin` the server doesn't serve, and one that would load a second copy of `effect`, `@usine/plugin`, or `@usine/github`. It then imports the package, within 30 seconds, and checks that its default export has every field of a manifest and that the manifest matches its entry and its `package.json`. A plugin that is refused, or fails, including one whose load stops on an error in its code, leaves the server running and shows a need. A key under `plugins` that isn't a plugin name loads no plugin. Every plugin's webhook is served at `POST /webhooks/<plugin>`, verified with the secret that its entry maps, including GitHub's.
- 94fdae5: `usine up` runs GitHub polling and schedule ticks as the bundled `github` and `schedule` plugins. A plugin whose source fails is started again with a delay while the other plugins and the server keep running, and `usine up` stops at startup with the plugin's name when a plugin can't be loaded. A promise that the process rejects without a handler is logged instead of ending the server. The `/webhooks/github` endpoint asks the `github` plugin to re-read the repository a delivery names.
- 5cf410b: Each plugin that declares a webhook receives its deliveries at `POST /webhooks/<plugin name>`, verified with the scheme and secret it declares. `/webhooks/github` is this route for the `github` plugin, with the same statuses and limits as before, and answers 404 when the instance has no GitHub App. A source failure's repair that names an operation shows no button in the web UI yet.
- 586f618: `GET /api/configuration/plugins` returns the instance's plugins. Each plugin has its package, version, contract level, adapter, load status, whether it runs, its last preflight, and its manifest. The manifest holds the settings schema, the secrets with whether each variable is set and never a value, the egress hosts, the streams, a sentence for each `uses` and `factoryEvents` entry, and the operations with the right each needs. The response also has the sentences about trust and agents' tokens. `POST /api/plugins/:name/preflight` runs a plugin's preflight on demand for an instance admin, answers an unknown name with HTTP 404 `plugin.not_found`, and answers HTTP 503 `usine.unavailable` with the `feature` `plugins`, "No plugin runs until the server's runtime starts.", before the runtime starts its plugins. `OperatorPlugins` (`@usine/orchestrator/operator`) serves both, and the OpenAPI document lists them.
- 586f618: The web UI has **Instance > Plugins**, which lists the instance's plugins under what trusting one means. A plugin's page shows how the server loaded it, its secrets with whether each is set, what it reaches, its streams, its operations with the right each needs, and its last preflight, with **Run preflight**. Its settings form renders the plugin's text, number, yes-or-no, and choice settings from the served schema and saves them as the plugin's entry, lists the other settings, and shows the default of each setting that the entry doesn't set. A refused save keeps the typed values and shows each problem at its field. **Edit** opens the entry as text for the other settings, and **Add entry** opens a new entry as text for a plugin without one. The configuration history lists plugin entries.
- 3756f0b: A run that only merges the base branch into its pull request no longer uses up the cycle budget. On a loop with a `ci` policy, usine refunds the cycle when every commit that the run adds merges a head of the base branch, including a merge with conflict resolutions. A retry withdraws the refund, and usine checks again when the next attempt starts to wait for CI. The limit of three refunds per item and loop between budget resets still applies.
- db87691: Set `charge: false` on a successful loop outcome to refund its cycle. CI fixes qualify when every failed check run and commit status also fails on the base head. Setup requests optional read access to commit statuses for CI refunds on private repositories. Each loop can refund up to three runs per item between budget resets. The fix task names those checks and the base commit. Needs attention and the desk show refunded runs separately.
- b26993c: `detail` (`GET /api/runs/:runId`) no longer takes the transcript cursors `after`, `before`, and `attempt`, so its MCP tool takes `runId` only; read a transcript with `runTranscript`, or the run's page with `GET /api/views/runs/:runId`. No operation description names the `X-Usine-View` header any more. `usine status`, `stop`, `restart`, and `upgrade` read the views only, so against an instance of an older release, `usine restart` and `usine upgrade` run without checking its running attempts and gateway variables, and each command says so.
- 3f9b7bd: Project operators can rerun GitHub Actions workflows from **Needs attention**, `usine rerun-workflow`, or a supervisor permission request. The new `operator.rerunWorkflow` endpoint supports all jobs or failed jobs and their dependents. The GitHub App needs the optional `actions: write` permission. After incomplete CI passes on the same head, usine applies the recorded completion labels and resolves the failure.
- 91b8765: A restart, a stop, and an upgrade now hand the running attempts over instead of refusing or waiting for them. usine starts no other attempt from the request on, finishes the short phases of its attempts for at most five minutes and the supervisor's turns for at most two, stops, and resumes the attempts at the next start. `usine stop`, `usine restart`, and `usine upgrade` do this by default; `--wait` waits for every running attempt first and replaces `--force`, which is removed. `usine stop`, `usine restart`, and an upgrade of a package pin print the attempts that the stopped server left unfinished, or that it left no count. `POST /api/upgrade` upgrades now when it names no `timing`, `"idle"` waits, and automatic upgrades always upgrade now. The upgrade helper takes its last database copy after the server stopped, and the new server touches no attempt until the helper records the upgrade as good, so a rollback finds the attempts as the old server left them. When the helper ends without that record, even before the new server first starts, the server starts no attempt until you restart it. A backup hook runs after that record. `GET /api/upgrade` lists each running attempt with what a restart now does to it and why, and has the sentences that the apps show. In the web app and the desktop app, **Upgrade now** is the main button and **Wait for running attempts** the second; a running run shows **Reconnecting** while the server restarts. When the desktop app quits or switches connections, it gives the local server that it manages the same time to hand its runs over, on Windows too, and **Quit now** or **Stop now** skips it. A parent process can ask `usine up` for a stop without a signal: with `USINE_STOP_REQUESTS=stdin`, each line `stop` on its standard input counts as one `SIGTERM`. The release that you run now performs the upgrade to this one, so install it once with **Upgrade when idle** or `{"timing":"idle"}`. On macOS, raise `ExitTimeOut` to `420` in the plist of the server.
- 5658c02: When GitHub, a worker, or its provider can't be reached while an attempt reattaches after a restart, usine tries again until it answers or a member cancels the run. The attempt keeps its worker slot, checkout, and conversation, and the run shows that it is reconnecting, with the last error (`RunView.reconnecting`). Before, the first temporary error ended the attempt. The new instance setting `settings.max_reattach_minutes`, unset by default, limits the time; when it passes, the attempt fails and the log names the limit and the last error. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. A provisioned machine from before the restart stays until usine has checked it for the attempt's checkout, also while the provider answers 404 for the machine but still lists it. In `@usine/executor`, `Executor` has the new method `maxReattachMinutes`, and `prepare` takes the retry of a reattachment as an optional second argument. `StepExecution` in `@usine/engine` has the new field `itemKey`. `MachineUnavailableError` has the new field `finding`, which tells a machine that is gone or a refused token from a failure that can pass, and `WorkerMachines.adopt` holds a machine without asking its provider.
- db87691: Needs attention lists a session’s remaining background work after its answer has waited 15 minutes. Operators can select **Return the answer now** to stop that work and return the stored answer. The default wait remains unlimited.
- d46eda4: When a turn of a supervisor conversation can't reopen the saved harness session, the new session's prompt starts with the earlier messages: each member message with its author and the names of its attachments, and each answer, up to 100,000 characters. The supervisor is told how many older messages were left out. The web UI and the desktop app show a line above that turn: **The supervisor started a new session. Earlier messages were sent again, without tool results.** The line says so when the messages were too long to send, or when the turn ended before the harness confirmed the new session. In the API, each turn of a conversation has `notice`, which is null or a catalog message such as `conversation.session_restarted`. In `@usine/core`, a turn that started can have `restarted` (`starting`, `replayed`, or `omitted`), which `restartTurn` sets.
- 58faf80: Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.
- 499b12f: Loops run alone on each item by default. Choose **Shared** under **Item access** for loops that read the branch without changing it. The desk names the loop that a queued event waits for.
- 94fdae5: **Needs attention** shows every failure of GitHub polling, of schedules, and of a loop that can't evaluate an item under **Source failed**, with an icon and colour for the severity that its source reported, the title, a button for each fix that the source offers, such as **Labels** for a label usine couldn't create, and the whole sentence, rendered as Markdown, in **Details**. An entry that explains other failures, such as the GitHub token or a GitHub access problem, shows alone. Failures whose causes name each other all show. The entries replace **Poll failed**, **Label preflight failed**, and **Schedule failed**, and their IDs change, so an entry that you dismissed shows again once after the upgrade.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
- cfdb0ee: Attach screenshots and files to supervisor conversations by pasting, dropping, or selecting them in the message box. Readers can preview images and download files. Each turn receives supported content directly or a path to the file in its workspace on either placement.
- 758e8ce: Supervisor conversations show total tokens and estimated cost, along with the amount the last turn added. Hover over the token count, tap it, or press Enter while it has focus to see exact counts and the token breakdown. Cost and breakdown appear when the harness reports them.
- 50e4ee3: Instance admins can start supervisor turns from matching factory events and repository items. Rules start paused, use their saver's current access, and share an optional daily limit. New and upgraded instances have no rules by default.
- 21df170: Needs attention links to supervisor requests you can answer. Project maintainers can allow edits to lanes alone. An unexpected failure in an allowed call reaches the follow-up turn, which can read individual stored results and errors when the prompt shortens them.
- 4e6d595: Instance admins can set standing instructions for the supervisor in **Instance > Settings > Supervisor persona** or with `settings.supervisor_persona` in YAML. Changes appear in settings history and apply to the next turn in every conversation.
- 586f618: `usine upgrade` checks the plugins that the instance declares before it installs: it reads each plugin's peer range on `@usine/plugin` from the installed package, or from the npm registry when the package isn't installed, and compares it with the `@usine/plugin` version of the target release. During 0.x and 1.x, it refuses a release that a declared plugin doesn't accept and names the plugin. From 2.0.0, it writes an `overrides` entry in the instance's `package.json` for each plugin of the previous major that the release serves through an adapter, so that npm installs the plugin without `--legacy-peer-deps` or `--force`, and says which plugins run through the adapter. It removes an entry when the plugin accepts the release or isn't declared, and updates the entries also when `@usine/server` is already at the target release. `usine upgrade --check` lists these plugins. `@usine/engine/local-sqlite` exports `runtimeStoreReaderLayer`, a read-only `SqlClient` over an existing runtime store.
- b26993c: The web UI reads its pages from the new `views` group, one endpoint per page under `/api/views`, instead of choosing a shape of an operator read with the `X-Usine-View` header, which the server no longer reads. The views are `navigation`, `attention`, `overview`, `project`, `projectBoard`, `taskPage`, `taskHistory`, `run`, `configuration`, `desk`, and `pullRequestFiles`. Each needs `read`, answers for the caller, and carries the `x-usine-stale-on` entry of the read that it replaces; no MCP tool is built from the group.
  
  Each operator read now has one schema for its one shape: `overview` answers `OverviewSummaryView`, `project` `ProjectSummaryView`, `task` and `projectTask` `TaskSummaryView`, `configuration` `ConfigurationSummaryView`, `desk` `DeskPage` with a required `omitted`, `detail` `RunBriefView`, and `pullRequestFiles` the new `FileChangesPage` of `@usine/core/files`, with a required `total` and `nextOffset`. `FileChanges` no longer has them. A board lane's `totalItems` is required, and `cardedItemKeys` moves from `BoardView` to the new `PagedBoardView`. `FactoryOverview` no longer has `identities`, which `NavigationView` has. `ProjectView` requires `runs` and `labels`, and `TaskView` its `runsTotal`, `comments`, `attemptChanges`, `runLanes`, and `outputs`. `@usine/api/changes` drops `ViewStaleness`, and a `ReadKey` is an operation ID only.
  
  `Operator.task(repository, item)` reads the full task, without a depth, and the new `Operator.taskSummary(repository, item)` reads its summary without reading the comments, attempt changes, run lanes, and outputs. `usine status`, `stop`, `restart`, and `upgrade` read the runs from `GET /api/views/navigation` and the gateway variables from `GET /api/views/configuration`, with no fallback. An instance of an older release answers HTTP 404 for them: `usine restart` and `usine upgrade` then stop it without checking its running attempts and gateway variables, `usine stop` doesn't name the runs that its drain waits for, and `usine status` shows the runs as unknown. Each command prints a line that says that the running usine is older than the CLI's release.
- 2102e22: The web UI chooses where a conversation with the supervisor runs. The message box has a **Runs on** control with **Instance** and your computers by name, and the agent, model, and effort of the chosen computer. A computer that can't run the message says why, such as "Not connected". Each answer says where it ran, such as "Ran on MacBook Pro · Claude Max". A turn that waits for a computer has **Run on the instance** and **Cancel**. A turn that lost its computer has **Try again**, and one that reached a usage limit says when the limit resets and has **Try again** and **Run on the instance**. A conversation stays at its place until you choose another one, also after you remove its computer. **Settings** has a **Supervisor** page, where you rename and remove your computers. A message that you write keeps its text and files while no place can run it. With a connected computer, you can start conversations on an instance that has no supervisor of its own.
- a048c27: Desktop releases with Windows signing configured include per-user installers and update archives for x64 and Arm64. Usine verifies the publisher of each Windows update and keeps settings, logs, and instance folders when you uninstall the app.

### Patch Changes

- ef995b1: The HTTP contract that clients use is in the new package `@usine/api`, published at its own version, 0.1.0, which depends only on `@usine/core` and `effect`. `UsineApi` at its root is the whole instance API; `@usine/api/operator`, `/auth`, `/setup`, `/providers` and `/changes` hold the groups, and `/overview`, `/board`, `/task`, `/run`, `/transcript`, `/desk`, `/needs`, `/configuration`, `/statistics`, `/conversation`, `/workers`, `/upgrade` and `/github` hold the view schemas. `@usine/orchestrator/operator` no longer re-exports the view schemas, and `@usine/orchestrator/operator/http` keeps only server helpers. `@usine/core` adds `attention`, `checks`, `configuration`, `expression`, `trigger`, `files`, `pull-request` and `run/submission`, and takes the schemas that views embed from `@usine/config`, `@usine/engine`, `@usine/executor`, `@usine/agents`, `@usine/expression` and `@usine/github`, which re-export them. `ProviderStatus` and `ProviderLoginView` move from `@usine/gateway` to `@usine/api/providers`. The server answers the sign-in, setup and provider endpoints from their declared groups, so each answer is encoded with its declared schema. The wire JSON, cookies, redirects and the OpenAPI document are unchanged, with two differences in status on those endpoints: a request body over 4 MiB gets HTTP 413 with an empty body instead of HTTP 400 with an `AuthenticationError` body, and a body that doesn't decode gets HTTP 400 before the HTTP 409 and HTTP 503 checks, such as adding a member while the instance acts as a personal identity, or a setup or provider request while the server has no setup or provider service.
- b4b7aca: Archive requests for conversations reach the server one at a time, in the order you made them, in the web UI and the desktop app. If you archive a conversation and unarchive it before the server answers, it ends in your list. In the web UI, a list refresh during a request no longer brings an archived row back for a moment.
  
  The menu of a conversation in the web UI now matches the desktop app: **Open**, **Copy link**, and **Archive**, each with an icon and a letter that selects it, and the row under the menu stays highlighted. A row shows an archive button beside its three dots while you point to it. The filter menu shows a mark before each entry, opens beside the titles of the list, and has **Clear filters**. In the desktop app, a conversation in the supervisor inbox shows the same archive button as a conversation in the sidebar, and the inbox filter menu leaves the titles in view.
- 53658ef: Archiving a conversation takes it out of the lists at once in the web UI and the desktop app, and puts it back with an error if the server refuses. The filters list only the conversations that match them: the open conversation no longer stays listed whatever the filter. Under **Unread**, a conversation you open stays listed until you change the filters. In the desktop app, the menu of a conversation has **Open**, **Copy link**, and **Archive**, each with an icon and a letter that selects it, and the row under the menu stays highlighted. A conversation in the sidebar shows an archive button while the pointer is on it. The filter button is always visible, its menu opens beside the list, and **Clear filters** turns every filter off. The commands `conversation.copy-link` and `conversation.clear-filters` are new.
- 27d95d8: Task pages, history, run lists, and pull request merge checks reuse the cached project board. Opening a task loads item details and run history only for the members of its card.
- c095ea5: The CI reconcile runs in its own fiber of the core, independent of the GitHub plugin: every `settings.poll_interval` seconds for every repository, and at once for a repository that a source's signal or a refresh names. CI waits complete while the GitHub plugin is failed or restarting. A repository whose CI reads fail three times in a row shows **CI of <repository> not read** in Needs attention, reported by `usine` under the key `ci:<repository>`; GitHub poll failures no longer count CI reads. `TriggerIntake.resets` returns a cycle-budget reset once a CI reconcile has admitted the CI fixes it replayed, so polling acknowledges a reset only after that. `SourceStatus.refreshed` takes the refreshed repository, and `SourceStatus.hints` subscribes to the repositories that signals and refreshes name. A reconcile that dies is logged and shown as **CI reconcile failed** under `usine` with the key `ci` until a reconcile of every repository completes, and the fiber keeps running; `Orchestrator.run` dies when the supervisor or the CI fiber dies instead of running on without it.
- 1bc3ee2: An attempt no longer ends as a success with nothing pushed when Claude Code restarts while a background command runs. The restarted process first reports that command with an empty result without a model turn; the session skips it and answers the message that continues the work. If such a result, or only an idle signal, ends a turn that follows an answer that waits for background work, the session still returns that answer. Any other successful empty result of Claude Code fails the session with "The agent session ended without an answer", unless queued user turns follow it, and so does a turn that the model answered in and that goes idle without a result, unless a message that starts another turn is pending. A message that arrives after a turn's result and before Claude Code is idle, or within the five minutes after the background work ends, gets its own answer instead of the earlier one, and a process restart sends it again if Claude Code didn't read it. If Claude Code cancels the message, the message is reported unread and the session returns the earlier answer. When a loop requires CI and a session ends as a success without its branch on origin, the attempt fails with "The agent session ended without pushing its branch.", and its checkout is salvaged. A run whose checkout is still at the head of the pull request that started it isn't affected. usine retries the attempt once, from the salvage if it was pushed, unless the attempt reported issues or the run has no automatic attempts left. A restart keeps the failure. The message names the processes that the kernel killed for memory in the attempt's container, with the memory limit. `@usine/core/attempt/failure` has `InfraFailure.branchUnpushed`, which `agentFinished` excludes, and `isBranchUnpushed`, `@usine/core/attempt` has `describeOutOfMemoryKills`, and `@usine/core/ci` has `startingHead` and `unpushedBranchFailure`. `AttemptRuntime.recordResult` and `AttemptJournal.recordResult` also accept an `AttemptFailure`, which `finished` returns as `FailureRecorded`.
- c400b70: The credential holder that keys a provider capacity group comes from the provider of the attempt's model, as the executor's credential route does. Behind a gateway that holds only the OpenCode Go key, an OpenCode attempt on an OpenAI model is grouped under its worker, whose key it uses, so two such workers no longer share a capacity wait. `CredentialHolderOf` in `@usine/core/worker` takes the brain's harness and model instead of the harness.
- 325c35d: The desktop app doesn't overwrite a `config.json` that it can't read. While the file is invalid, an alert shows the error with a **Reload** button, and adding, renaming, or removing a connection or switching the update channel fails with a message. After a failed write, the alert stays until a write works. A wrong value costs only itself, and the message about it names its place and shows a key or value only when it looks like a chord or an ID. An edit made during a save is kept, a file that stays empty is written again, keys that the app doesn't know stay in the file and in each connection, connections keep their order, and a linked file stays a link with its permissions. Removing a connection removes its entry or fails with a message, and a connection whose `id` you change while the app runs keeps its sign-in, and its open page if it is the current one. Each sign-in token is saved with the origin of the server that issued it and goes to no other server: after you change the `origin` of a connection by hand, you sign in again. The app doesn't use tokens that earlier versions saved, so you sign in to each remote connection again once.
- cd228d6: The desktop configuration editor shows line numbers, explains file errors, and identifies who last changed an entity. Press **Command+Enter** on macOS or **Ctrl+Enter** on Windows and Linux to save from the editor or label form. Press **Ctrl+Space** in a loop expression or prompt to open the field list.
- 198aeaf: In the desktop app, an image attachment in a supervisor conversation keeps its proportions when it finishes loading after the message appears. Project avatars show up as soon as they load.
- ba7a2d3: The desktop app explains where it saves your remote sign-in token. On macOS, it labels the Keychain item **Usine – Remote instance sign-in** when you sign in and explains why Keychain may ask for permission when you reconnect.
- 1ad5feb: In the desktop app, the **Loops** page is read-only for members who can't change the project's loops, as in the web app. The loop drawer shows each field as text, and **New loop**, **Save**, and the label forms don't appear. Before, the server refused the change when you saved it.
- e771d2b: The desktop app shows where you can post supervisor messages, hides live session controls when you can't intervene, and explains when permissions block all run actions. If you have no project access, you can still manage tokens and switch connections.
- 1211154: The desktop app has an icon in the macOS menu bar, or in the system tray on Windows and Linux. Its menu lists what needs you, the failed runs, and the running runs, and approves a run without opening the window. Closing the window now keeps the app running while the icon shows. To quit, choose **Quit usine** in the menu. To make closing the window quit the app again, turn off **Show in menu bar** or **Show in system tray** in **Settings…**, or set `menu_bar` to `false` in `usine-rune/config.json`. **Settings…** also has a new switch, **Open at login**.
- fae950b: In the desktop app, you can't drag a board card that you don't have permission to move, and **Move to** in its menu is disabled with the server's reason. When the app can't check a pull request, the task page shows **Could not check the pull request** with the error and lets you check again. Without permission to merge, **Merge** is disabled with the server's reason instead of hidden.
  
  In the desktop app and the web app, the merge confirmation closes when a new check changes the merge method. Both apps send the method that you confirmed, and the server refuses the merge when it would use another one. The task page then shows the server's reason.
- 4653153: Every menu in the desktop app now works with the keyboard: the arrow keys move through it, **Enter** selects, and **Escape** closes it. On a board card, **Run history** and **Move to** open beside the menu. The arrow keys also move through the repositories that you can register. Choices with several segments, checkboxes, progress bars, field labels, and the mark that shows that the app is waiting each have one look. Where the segments don't fit in one row, they continue on the next instead of being cut off.
- 3f50e18: Every switch in the desktop app has the same look, with a round knob, and works the same way. **Space** and **Enter** both move it. A screen reader reads the name of the setting, such as **Enable supervisor**, and whether it is on.
- 8da6724: The desktop command palette lists actions for the current page or run drawer. You can move tasks, manage runs, and save settings from the keyboard. Disabled actions show the permission you need.
- d38affd: You can bind a key to every page of the desktop app, such as `repository.open:core/acme/app`, `binding.open:core/ada`, `rule.open:triage`, `plugin.open:github`, or `run.open-page`, and `history.open` also takes a project. The link to a loop on an agent's page and on a repository's page now opens the loop, not only the **Loops** page of its project.
- 20cb5a5: The configuration API converts plugin drafts between form values and YAML. It checks package names and secret environment variable names before save and preserves plugin settings when you switch editors in the desktop app.
- da48fff: The **Desktop updates** window has one switch, **Get pre-release versions**, in place of the **Stable** and **Next** buttons. The switch takes effect without a confirmation, and an update still installs only when you select **Restart to update**. A **Pre-release** badge appears beside the version of a pre-release build, and a stable build has none. The new command `update-channel.toggle` does the same from the command palette or a key. The web and desktop apps call the release channels **Stable** and **Pre-release**. The values in the configuration and the API don't change.
- 3012f83: The desktop board loads more cards as you scroll and lets you retry a failed page. In project settings, you can drag lanes to reorder them and see each repository's lane count, GitHub label status, and matching loops. Hover over a project with multiple repositories in the sidebar to see the count.
- 3641ba3: The desktop app remembers your reading position, expanded details, and unread updates for up to 20 runs for 30 days. The outline highlights the current checkpoint as you scroll. Select a checkpoint to jump to it.
- 9524484: In the desktop app, a control, its menu entry, and its palette row show the same shortcut when several run the command: the first one in the keymap, whether or not it names the target. The tooltip of **Retry** in the menu of a task's step shows its shortcut. **Open run page** in the run drawer shows a shortcut that names the run without its project, such as `run.open-page:run-142`, while that project is open. The filter menu of the conversation lists shows only shortcuts with **Command**, **Ctrl**, or **Alt**, because the open menu can use any other key itself.
- bcc6d2b: The desktop app reuses connections and requests compressed responses from remote instances. It uses HTTP/2 when available. When you reconnect with a saved sign-in, the app checks compatibility and your session in parallel, then loads the overview and other instance data together.
- c9cbf13: The desktop run page and drawer explain why a run is waiting and warn about personal GitHub token access. You can expand long tool output and copy the highlighted JSON trigger payload. **Retry with current agent** appears only when the agent definition has changed and the server allows the action.
- 537d3e1: In the desktop app, several commands can share a default keyboard shortcut. The shortcut runs the first command that applies where you are, and goes on to the focused element when none applies. A shortcut that you set in the `keymap` object of `config.json` still runs only the command that you name. The account menu, the filter menu of the conversation lists, and the menus of conversations, loops, runs, and tasks show the shortcuts of their commands, as does the tooltip of each control that runs one.
- 900bc4d: In the desktop app's sidebar, **Projects** is always listed, and each agent shows the mark of its harness. The toolbar button that opens the command palette is named **Search**. The history of one agent, worker, loop, or other entry keeps that entry in the breadcrumbs. The outline beside a walkthrough sits on the page instead of in a darker column.
- 325c35d: The desktop app's sidebar is a foldable tree: running work, conversations, each project's pages, and the instance's agents and workers. A conversation opens at full width. Agent and worker pages show their settings in an inspector on the right. A status bar shows the connection, running runs, entries that need you, and worker slots, and the Dock or taskbar icon shows how many entries need you. Long paths and hashes wrap inside alerts and messages. You can change the app's keyboard shortcuts, or add your own for any command in the palette, in the `keymap` object of `config.json`. You can also reorder or hide the entries of the sidebar, status bar, inspector, and Overview in its `layout` object.
- 6969455: The dialog that the desktop app shows while its local server stops is shorter. It says how many runs finish their current step, such as **Finishing the current step of 2 runs.**, and follows that number until the server stops. When no run is in a short step, it shows only its title and **Quit now** or **Stop now**.
- 999f844: The desktop app highlights syntax in walkthrough excerpts and file diffs, transcript edits, and settings history and conflict diffs. Changed words keep their background highlights in unified and split views.
- a249aac: On the desktop task page, you can download step outputs as JSON and open the Tasks list for a repository. The app links to complete descriptions on GitHub, explains missing attempt comparisons, and shows the new commit when a pull request changes during merge confirmation.
- ea07021: In the desktop app, colored and dim terminal output in a run's tool calls is readable in every theme. A tool call whose input was not loaded now always shows its input, subject, and duration after you select **Load earlier transcript**.
- 246f873: The desktop app has seven themes: Catppuccin Mocha (the default), Tokyo Night, Gruvbox Dark, and Nord are dark, and Catppuccin Latte, Solarized Light, and Rosé Pine Dawn are light. Choose one under **Theme** in **Settings…**, in the command palette, or with a key bound to `theme.select:<theme>`. The window changes at once, and the app saves your choice as `theme` in `config.json`. **Settings…** is now also available on Linux. GitHub labels and syntax colors follow the theme.
  
  The desktop app also fixes text and layout defects that existed before the themes:
  
  - States, counts, links, times, and key hints are readable in every theme, also on a hovered or selected row.
  - A long elapsed time, such as "396 h 19 min", is no longer cut.
  - The filter of **Tasks** shows its clear button only when it has text.
  - The statistics cards have equal heights, and chart labels sit on their grid lines, bars, and days.
  - The first lines of table rows align in **Tasks**, **Running**, **Stalled**, and **Workers**.
  - A modified file has the same amber mark in the diff and in the walkthrough.
  - The focus ring follows the theme.
  - A menu opens with the current choice in view.
- 01454c8: The status bar of the desktop app shows the cost and tokens so far of the running runs. On macOS and Windows, **Settings…** in the account menu opens the settings of the app, with a switch for the badge on its icon.
- 67b375c: The desktop app shows a supervisor turn that waits for a member's computer, in the conversation and in the supervisor inbox, with **Cancel turn**. A turn that failed at a usage limit shows when the limit resets.
- 42758ef: The desktop app opens pages in tabs. Command+click, or Ctrl+click on Windows and Linux, and a middle click open a page in a new tab, and `mod+t` opens the palette to choose one. A tab keeps its scroll position, filters, and unsaved edits while you work in another, and the tabs of each saved connection come back after a restart. The breadcrumbs move from the toolbar to the first row of the page. `mod+1` to `mod+9` select a tab, so **Overview** opens with `mod+shift+o`, and the new `tab.*` commands can have keys in `keymap`.
- 47f08e2: The desktop app shows progress when you act on an attention item. As soon as the server confirms the action, the item disappears and the app refreshes the visible data in the background. You can move another board card while the previous move syncs. Sent messages stay visible until the conversation includes them.
- c095ea5: The server lends the instance's GitHub identity to plugins as the `github` host service, limited to the registered repositories. The instance keeps one GitHub backoff: a rate limit that a plugin, a merge, a Board move or the CI reconcile meets delays every later GitHub request. A request that GitHub refuses with 401, 403 or 404 asks for a GitHub access check, and Needs attention shows the GitHub token entry from the last request sent with a personal identity's token. `pluginRegistryLayer` builds the bundled plugins' registry with the host services that the runtime lends.
- c095ea5: The `github` plugin's source uses only the plugin contract and the `github` host service: it reads its loops and repositories from its subscriptions, creates declared labels and keeps the label catalog in its cursor, and checks its settings, refusing webhooks with a personal identity at `webhooks.mode`. `@usine/github/items` and `@usine/github/failure` hold the item formats and failure helpers that the core and the plugin share, including `latestPollAt` and `failureGotToken`, the one rule for whether a failed request got the token, `RefreshHint.Item` names its stream, the supervisor starts a running plugin again when its settings change, and `@usine/orchestrator/label-reconciler` is removed.
- 560eeee: For an instance-local `@usine/server` pin, `usine upgrade`, `usine upgrade --check`, and `usine status` use the instance's `upgrade_channel`. If the pin is newer than the channel release, the check explains why the pin stays unchanged.
- 5735e53: The macOS disk image adds a contrasting background behind the Usine and Applications labels so you can read them with either Finder text color.
- 35b163b: A supervisor permission request in **Needs attention** has no **Dismiss** in the desktop app, because only an answer removes it. The web and desktop apps show **Dismiss** only on the entries whose `can.dismissNeed` allows it. On a permission request, `can.dismissNeed` and `can.undoDismissNeed` give the reason `Answer the request to remove it.`
- c095ea5: The `github` plugin moves to its own package, `@usine/plugin-github`, which depends on `@usine/plugin`, `@usine/core` and `@usine/github` only and reaches GitHub through the `github` host service. Its root entry exports the plugin as default, with its stream descriptors, settings schema and settings check. The orchestrator registers the `github` and `schedule` plugins in its composition root: `@usine/orchestrator/shipped-plugins` replaces `@usine/orchestrator/plugins/bundled` and exports `shippedPlugins`, `shippedStreams`, `shippedStreamCatalog` and `configuredPluginSettings`, and `@usine/orchestrator/polling-triggers` is removed. A plugin's layer and its settings check run with their host services and the optional services that their manifest lists only, and no service of the core.
- 905f42e: Every GET endpoint of the contract declares which change notices make its answer stale. `@usine/api/changes` exports the `StaleOn` annotation, the `staleness` table keyed by operation ID, and `isStale` and `isStaleAfter`, which apply it to a change or a notice. The OpenAPI document publishes each entry as `x-usine-stale-on`, and the web UI refreshes its reads from this table.
- 94fdae5: Before a queued run opens, usine reads its item again through the plugin that serves the loop's stream. When the plugin doesn't answer within five seconds, the run opens with its loop's settings, as before, and instance admins see a source failure of the plugin in Needs attention, such as **Plugin github: current failed**, until the plugin answers again.
- c400b70: Saving or importing a configuration refuses an agent whose model names a provider that its harness doesn't list, such as `harness: opencode` with `model: anthropic/claude-x`, and lists the providers to choose from. `admitBrain` reports it as a missing `model-provider`. A configuration that an earlier version stored with such an agent still loads, with a warning in the logs that names the agent, the worker, and the revision, and saves are refused until the agent is fixed.
- 473b47b: The board recovers missed GitHub issue edits, label changes, and closures on the first poll after startup and during periodic open-issue checks. The GitHub plugin fetches the latest issue and reevaluates its loops even when GitHub reports no repository changes.
- f0ec7b5: The supervisor recovers without a restart after a failed startup check, such as when Docker starts slowly after a host reboot. usine checks again every minute and when a message arrives, and the supervisor's status says that it retries.
- 36a60bf: Press Enter to send a message in Conversations or to a running agent. Press Shift+Enter to insert a new line. Conversations and run transcripts show the same expandable tool calls and render Markdown as responses arrive.
- 1e1b721: The supervisor checks the item and destination before asking a member to allow a board move. Both move endpoints accept a writable lane ID or a unique lane name. Lane errors list the writable IDs or explain how to configure a writable lane. When an approved call fails, the conversation shows the API error message.
- 0baa705: usine prepares the supervisor sandbox image only when you set `settings.supervisor`. Instances without a supervisor skip image pulls and the associated warnings. You can configure a supervisor while usine is running. Clearing the setting cancels an active pull and stops retries.
- 6abae67: Tooltips in the web UI have the `tooltip` role, so assistive technology identifies them as tooltips.
- 28a98b1: Transcript entries refresh the open run, desk, and statistics without reloading boards, tasks, attention, and navigation on every entry. Needs attention still refreshes when a worker stops responding or recovers, a background wait changes, or a pool reports its limits. Applied interventions still refresh those views immediately. Increases in token usage refresh them at most once every 30 seconds per attempt.
- 580c61f: A slow or failed verification of a finished attempt's pull request no longer runs the agent again. Each try of the verification has 30 seconds instead of 10. A verification that times out or whose `git` read fails repeats, up to three tries with backoff. Each GitHub read still makes up to three calls within a try. If a read fails all three and no other candidate branch or pull request verifies, the verification ends without another try. If the verification fails, the run fails in **Needs attention** with the reason of the last try, keeps the agent's report and commits, and waits for the operator. `InfraFailure.agentFinished` marks this failure, and `isAutoRetryableFailure` refuses it. Each read logs its command, duration, and outcome.
- 33f1ddd: Require both the compiled payload and the Markdoc source when the task page extracts a walkthrough from a stored output.
- 0c1a953: The web UI limits remote images to `https://github.com` and `https://avatars.githubusercontent.com` for repository marks and avatars. It also allows images from the UI origin and data URLs.
- a937d16: Show tooltips for run times, failure and stall notes, and labels on board cards and for task details in the Tasks list. Links and buttons show their tooltips on keyboard focus as well as hover.
- Updated dependencies [3b170af]
- Updated dependencies [5c4e320]
- Updated dependencies [ef995b1]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [aed3801]
- Updated dependencies [d240734]
- Updated dependencies [94fdae5]
- Updated dependencies [68fd65f]
- Updated dependencies [94fdae5]
- Updated dependencies [27d95d8]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [5cf410b]
- Updated dependencies [09cbd14]
- Updated dependencies [473b47b]
- Updated dependencies [c095ea5]
- Updated dependencies [1bc3ee2]
- Updated dependencies [14edee7]
- Updated dependencies [d4f63fe]
- Updated dependencies [2102e22]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [2102e22]
- Updated dependencies [905f42e]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [93a9fa8]
- Updated dependencies [0c1a953]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [6ea04e5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [499b12f]
- Updated dependencies [01454c8]
- Updated dependencies [a8cc027]
- Updated dependencies [20cb5a5]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [91b8765]
- Updated dependencies [94fdae5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [c095ea5]
- Updated dependencies [94fdae5]
- Updated dependencies [93a9fa8]
- Updated dependencies [5c4e320]
- Updated dependencies [3609688]
- Updated dependencies [12fbfdf]
- Updated dependencies [b3cdd02]
- Updated dependencies [94fdae5]
- Updated dependencies [499b12f]
- Updated dependencies [815d72c]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [94fdae5]
- Updated dependencies [35b163b]
- Updated dependencies [905f42e]
- Updated dependencies [b26993c]
- Updated dependencies [b26993c]
- Updated dependencies [35b163b]
- Updated dependencies [5cf410b]
- Updated dependencies [b26993c]
- Updated dependencies [35b163b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [94fdae5]
- Updated dependencies [586f618]
- Updated dependencies [5cf410b]
- Updated dependencies [5cf410b]
- Updated dependencies [586f618]
- Updated dependencies [c095ea5]
- Updated dependencies [586f618]
- Updated dependencies [586f618]
- Updated dependencies [94fdae5]
- Updated dependencies [c095ea5]
- Updated dependencies [586f618]
- Updated dependencies [5658c02]
- Updated dependencies [6ea04e5]
- Updated dependencies [94fdae5]
- Updated dependencies [905f42e]
- Updated dependencies [560eeee]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [c400b70]
- Updated dependencies [b26993c]
- Updated dependencies [473b47b]
- Updated dependencies [3f9b7bd]
- Updated dependencies [c095ea5]
- Updated dependencies [91b8765]
- Updated dependencies [5658c02]
- Updated dependencies [f0ec7b5]
- Updated dependencies [f0ec7b5]
- Updated dependencies [f0ec7b5]
- Updated dependencies [db87691]
- Updated dependencies [8125f99]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [58faf80]
- Updated dependencies [94fdae5]
- Updated dependencies [7555b53]
- Updated dependencies [94fdae5]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [0baa705]
- Updated dependencies [21df170]
- Updated dependencies [4e6d595]
- Updated dependencies [28a98b1]
- Updated dependencies [94fdae5]
- Updated dependencies [94fdae5]
- Updated dependencies [91b8765]
- Updated dependencies [586f618]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
  - @usine/api@0.2.0
  - @usine/engine@0.10.0
  - @usine/core@0.11.0
  - @usine/github@0.9.0
  - @usine/orchestrator@0.10.0
  - @usine/gateway@0.5.0
  - @usine/config@0.10.0
  - @usine/executor@0.9.0
  - @usine/agents@0.9.0
  - @usine/expression@0.7.1
  - @usine/plugin@0.1.0
  - @usine/durable@0.6.0
  - @usine/plugin-github@0.1.0
  - @usine/plugin-webhook@0.1.0
  - @usine/plugin-schedule@0.1.0
  - @usine/web@0.11.0

## 0.10.0

### Minor Changes

- 8193e98: Creating another GitHub App is a supported action. In setup mode, **GitHub App can't be installed on** and **GitHub rejected the credentials of App** have **Create another App**, which asks for a confirmation, moves `.usine/github-app.json` to `.usine/github-app.replaced-<UTC time>.json` with mode `0600`, removes `.usine/github-app-setup`, and returns to **Connect GitHub** with **Create a GitHub App** selected and the organization filled in. For a stopped instance, `usine replace-github-app` does the same; it refuses while `usine up` runs in the folder, without a credential file, and while `USINE_GITHUB_APP_ID` or `USINE_GITHUB_PRIVATE_KEY` is set. The access problem text names the command instead of the guide's manual steps, in setup, **Needs attention**, conversations, attempt failures, and `usine status`. The new setup endpoint is `POST /api/setup/replace-app`. In `@usine/orchestrator`, the `NoApp` setup state adds `replaced`. In `@usine/github`, `local-secrets` adds `setAsideLocalSecrets`.
- 7ad670c: **Needs attention** names each reason that the GitHub App can't work or can't reach a repository in the registry, under **GitHub access**, with the fix and a link that opens the GitHub page where you make it: for example **GitHub App can't be installed on Humans-Connexion** for an App that a personal account owns, with a repository of the organization `Humans-Connexion`. usine checks at startup, every 15 minutes, every minute while a problem remains, and soon after GitHub refuses a poll request with 401, 403, or 404; failed checks back off up to 15 minutes, and three in a row show **GitHub access checks failing**. An instance admin can select **Check again**, which calls the new `POST /api/github/access/check`. A member who sees a GitHub access entry no longer sees the **Poll failed** and **Label preflight failed** entries of the refusals that it explains. **Poll failed** entries get **Details**, with the whole message and its links, such as a SAML authorization link. In `@usine/orchestrator`, `NeedView` adds `GitHubAccessNeed` and `GitHubAccessCheckFailedNeed`, `RepositoryPollFailure` and `LabelPreflightFinding` add the HTTP `status` of a `GitHubApiError`, the operator exports `GitHubAccessView`, `RuntimeApp` adds the App's `inspector`, `appRuntimeGitHub` takes a `RuntimeApp`, and `gitHubAppLayer` also provides `GitHubAccessInspector`.
- 81df441: When the GitHub App can't read a repository, a supervisor turn and an attempt in that repository fail with the same text as the **GitHub access** entry in **Needs attention**, with its fix and link, instead of `The GitHub App installation has no access to "<repository>"`. For an App that the personal account `andril-huco` owns and a repository of the organization `Humans-Connexion`, the turn says that the App can't be installed on Humans-Connexion and to transfer it under **Advanced** in the App settings. The text names only that repository. Unless the last check ended less than a minute ago, usine checks the access again first, once for all the turns and attempts that fail meanwhile. `usine status` prints the last check under its `github` line, such as `access ok, checked 3m ago` or each problem with its link, from the new admin read `GET /api/github/access`. In `@usine/orchestrator`, `GitHubAccess` adds `explain`, and the Operator adds `githubAccess`.
- ec70db4: A local instance can act on GitHub as your own account instead of a GitHub App: set `github.identity: personal` in the settings document and restart. usine reads the token of your `gh` login, or `USINE_GITHUB_TOKEN`, and configuration validation refuses the setting while a worker isn't local or webhook hints are on. With a personal identity, usine enrolls the token's account as an instance admin at startup; only that account signs in, with the one-time sign-in link, and keeps its admin access. Other members keep their records and role bindings for a switch back to a GitHub App, and their browser shows why they can't sign in, with a sign-out button. The first start with the App again removes the member and binding that the personal identity added. `usine status` shows a `github` line with the account and the token's source, and `GET /api/github` returns the same facts without the token. The guide "Use your GitHub login" describes what attempts can access and how to switch back. `GitHubIdentityKind` in `@usine/core/github-identity` replaces `IdentityKind` from `@usine/github/identity`. In `@usine/config`, `UsineConfig` has `github.identity`, and `personalIdentityRefusal` explains why a configuration can't use a personal identity. In `@usine/github`, `PersonalWriter.source` names where the token comes from. In `@usine/orchestrator`, a change to `github` needs a restart while workers run, the operator API has `GET /api/github` (`GitHubIdentityView`, `gitHubIdentityView`), and the configuration editor refuses binding changes that remove the instance admin access of `KeptAdministrator`.
- 2764b67: With a personal identity, when usine can't use your GitHub token while it runs, for example after `gh auth logout`, **Needs attention** shows one **GitHub token unavailable** entry with the reason, the fix, and since when, instead of a **Poll failed** entry for each repository. A project member who doesn't see the entry still sees the **Poll failed** entries of their repositories. A loop with `check` gets a **Check run not posted** entry that says GitHub lets only GitHub Apps create check runs. **Instance > Members** reads `GET /api/github` and, with a personal identity, has no **Add member** form and says why. A dismissed **GitHub access** entry now stays dismissed while later checks find a problem with the same kind, App, accounts, repositories, and permissions, even when GitHub's message, a time, or a settings link changes. In `@usine/orchestrator`, `NeedView` adds `GitHubTokenNeed`, `CheckRunsWithheldNeed` adds `reason` (`withheld` or `personal-identity`) and `login`, and `PollCycle` adds `tokenUnavailable`.
- fd0e6db: Setup's **Check installation** checks the GitHub App, its installation, and each repository in the registry, and lists each problem with its cause, its fix, and a link to the GitHub page where you make the fix: the same text as **GitHub access** in **Needs attention**. For an App that the personal account `andril-huco` owns and a registry repository of the organization `Humans-Connexion`, setup stops on **GitHub App can't be installed on Humans-Connexion** with the transfer instruction and **Open advanced settings**, instead of continuing to sign-in. Setup also stops on a problem that affects every repository, such as rejected App credentials, which used to fail the check with HTTP 502. Other problems, such as a repository that the installation doesn't include, appear under **GitHub App access**, and **Open usine** stays available. In `@usine/orchestrator`, the `NeedsInstallation` setup state replaces `url` and `message` with `problems`, and `Repositories` and `Ready` add `problems`.
- dd4bdc4: Setup opens on **Connect GitHub**, which offers **Use my GitHub login** next to **Create a GitHub App**. When every worker is local and usine can use the token of your `gh` login or `USINE_GITHUB_TOKEN`, setup selects your login and shows what it means: usine acts as your account, and agents can reach every repository you can. **Continue as** followed by your login checks that your account can push to each registry repository; it lists the repositories it can't use, with the reason and the fix, and saves nothing, or it saves `github.identity: personal`, makes your account the instance admin, and signs your browser in as that account. The option is off while a worker isn't local, and shows why usine can't use the token, with **Check again**, such as when `gh` isn't signed in. With `github.identity: personal`, `usine up` serves setup mode with that reason instead of stopping, and **Create a GitHub App instead** switches the instance back to the App. `POST /api/setup/identity` saves the choice before the runtime starts; only the setup session of the one-time sign-in link, the local admin token, or the token's own account can choose the personal identity, and only the setup session's browser gets a session as that account. In `@usine/orchestrator`, the `NoApp` setup state adds `personal` (`PersonalReady`, `PersonalUnavailable`, or `PersonalNotLocal`), the `PersonalReady` and `PersonalUnavailable` states are new, and `SetupIdentityOutcome` is the result of the choice. In `@usine/github`, `PersonalWriter.workflows` says whether the token has the `workflow` scope (`WorkflowAccess`).
- 79d02d8: Before the GitHub App exists, setup looks up the owner of each registry repository on GitHub. When one organization owns them, setup fills in **Organization** in the App form and says that an owner of the organization, or a GitHub App manager in it, can create the App there, and that only an owner can install it. For a personal account, the field stays blank and the hint says to sign in to GitHub as that user; for an owner that GitHub doesn't have, such as `YOUR_ORG`, the hint asks to correct the registry and links to the new [Fix GitHub access](https://docs.usine.dev/guides/fix-github-access/) guide; for repositories on several accounts, setup warns that one installation covers one account. The `NoApp` and `MissingKey` setup states of `@usine/orchestrator` add `owners` and `repositories`.

### Patch Changes

- dd4bdc4: A blank `USINE_GITHUB_TOKEN`, in the environment or the instance `.env` file, is refused with `USINE_GITHUB_TOKEN is empty. Set it to a GitHub token, or remove it to use your gh login.` instead of falling back to the gh login; other blank variables still read as unset. In setup mode, operator actions fail with `GitHub isn't connected. Finish setup to use operator actions.`, which no longer names the GitHub App.
- d97babd: Attempts can run with a personal GitHub identity, as the operator's own account, and every attempt's token stays out of its transcript. In `@usine/core`, `WriterAccount`, `WriterAccountId`, and `WriterLogin` (a bot login or a user's login) replace `BotAccount` and `BotUserId`, a RunSpec's `botLogin` accepts a user's login, and `hasAgentSignature` tells whether a comment ends with an agent's signature. In `@usine/executor`, `CredentialProvider.issue` takes the attempt's worker (`CredentialWorker`), `WorkerCredential.username` sets the user name that git and gh in the attempt use (`x-access-token` by default), `writerLoginFor` replaces `githubBotLogin`, `CheckoutRequest.writerLogin` replaces `botLogin`, supervisor sources fetch with a `SourceCredential`, and the executor replaces the attempt's tokens with `[REDACTED]` in transcript events and in the result before they are stored. A local worker keeps each attempt's credential under `.usine/credentials/`, and `usine up` removes the folders that a crash left. In `@usine/github`, `GitHubIdentity` has a `kind`, `PersonalWriter.account` is a `WriterAccount`, `readsActors` tells whether an expression reads label actors or authors, and `GitHubItemHistory.writerChanges` replaces `appChanges`: for a user's login, it counts only the comments and reviews that end with an agent's signature. In `@usine/orchestrator`, `gitHubCredentialLayer` gives a personal identity's token only to attempts on local workers; with a personal identity, approval conditions that read label actors or authors always require approval, a run's GitHub changes leave out the operator's own label changes and unsigned comments, and `RunDetailView.personalToken` names the token's account and the run's access. `PollingTriggers`, `ScheduleTriggers`, `CiMonitor`, `triggerConditionLayer`, and `engineItemChecksLayer` require `GitHubIdentity`.
- b3c4361: When GitHub refuses a request with HTTP 403 and an `X-GitHub-SSO` header, because the token isn't authorized for an organization's SAML single sign-on, the error message says so and includes GitHub's link to authorize the token, for example `GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https://github.com/orgs/acme/sso?authorization_request=… to authorize it; the link expires after one hour.` Poll failures, label failures, and attempt credential failures show this message instead of a bare 403. A rate limit on the same response is still reported as a rate limit.
- Updated dependencies [dd4bdc4]
- Updated dependencies [8193e98]
- Updated dependencies [7ad670c]
- Updated dependencies [ce18ab3]
- Updated dependencies [81df441]
- Updated dependencies [45edb23]
- Updated dependencies [ec70db4]
- Updated dependencies [d97babd]
- Updated dependencies [2764b67]
- Updated dependencies [b3c4361]
- Updated dependencies [fd0e6db]
- Updated dependencies [dd4bdc4]
- Updated dependencies [79d02d8]
- Updated dependencies [69ba850]
  - @usine/orchestrator@0.9.0
  - @usine/github@0.8.0
  - @usine/config@0.9.0
  - @usine/core@0.10.0
  - @usine/durable@0.5.0
  - @usine/agents@0.8.2
  - @usine/engine@0.9.1
  - @usine/gateway@0.4.2

## 0.9.0

No changes in this release.

## 0.8.0

### Minor Changes

- 6676181: A project maintainer can merge a task's pull request from its task page with **Merge**, which sends the head that the page shows and confirms the pull request, the merge method, and the head's short SHA. usine refuses the merge, and the button says why, when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head hasn't passed (usine's own check runs, such as a walkthrough, don't count), or a run of the task is queued or running. A project's `release_branches` lists the head branch patterns that usine never merges, and a repository's `merge_method` names the method, else usine uses squash when the repository allows it, else merge, else rebase. The task's history lists each merge, and usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request. The operator API adds `mergePullRequest` and `mergeCheck` at `/api/projects/:owner/:repository/pulls/:item/merge`, which `usine mcp` serves as tools; a supervisor turn's merge is a permission request that only **Allow once** answers. `@usine/core` adds `@usine/core/merge`, `@usine/github` adds `GitHubMerges` at `@usine/github/merge`, `@usine/engine` stores merges in `usine_pull_request_merges` through `PullRequestMerges` at `@usine/engine/pull-request-merges`, and `@usine/orchestrator` adds `PullRequestMerger` and `TaskView.merges`.
- 8885678: With `settings.output_retention_days`, usine deletes the content of the step outputs of issues and pull requests that closed or merged more than that many days ago, and keeps their metadata. Without it, nothing is deleted. The task page shows such a walkthrough as removed, with the time, in **Walkthrough**, and such an output as **Removed** under **Outputs**. `GET /api/runs/:runId/outputs/:name` answers `410` with `StepOutputPrunedError`. **Instance > Settings** shows and edits the setting.
- 96e0008: The task page opens on a **Walkthrough** tab when a run of the task stored a `balade.walkthrough` output. The tab renders the pull request's newest walkthrough in the page, marks one whose commit isn't the pull request head, and offers the walkthroughs of older heads. The `tab` and `section` search parameters link to a tab and a walkthrough section. **Result** lists the task's other outputs with the run that wrote each and a JSON download. `GET /api/runs/:runId/outputs/:name` returns an output's content, gzip-encoded with an immutable `ETag`, and answers `404` for a run of a project you can't read.
- 15641bd: A pull request loop can set `check`, the name of a GitHub check run, such as `usine/walkthrough`, that usine posts on the head of the pull request that started each run: in progress once an attempt starts, success when the head has a stored output of the loop from this run or an earlier one, failure when the run closes without one, and cancelled when you cancel it. Each run has one check run, whose **Details** link opens the pull request's task page, and the loop form and the Flow drawer edit the name. The GitHub App now requests **Checks: read and write**, which an installation may withhold: runs then succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. CI waits leave out the check runs that the App posts, so they never hold or fail a wait. `@usine/core` adds `@usine/core/check-run`. In `@usine/engine`, `Submission` and `RunSnapshot` add `check`, `usine_trigger_events` adds the nullable `check_name` column, and `@usine/engine/run-checks` stores each run's check run in `usine_run_check_runs`. `@usine/github` adds `GitHubCheckWriter` at `@usine/github/check-writer`, `Installation` adds `checks`, and `tokenPermissions` takes the installation's grants. `@usine/orchestrator` adds `RunChecks` and `InstanceOrigin` at `@usine/orchestrator/run-checks`.
- 105f5eb: The **Walkthrough** tab loads a changed file when the reader opens its row, so a walkthrough built with `balade build --file-content none` can hold each file's hunks and blob SHAs instead of its content, and still offers context expansion. The operator API adds `projectBlob` at `GET /api/projects/:project/:repository/blobs/:sha`, which returns a blob's text to a member who can read the project. usine caches blobs under `.usine/blobs` in the instance directory, up to 256 MB, and answers 413 for a blob over 8 MiB, 415 for one that isn't UTF-8, and 503 with `Retry-After` when GitHub limits the request rate. `@usine/core` adds `BlobSha` to `@usine/core/repository`, `@usine/github` adds `GitHubBlobs` at `@usine/github/blobs`, and `@usine/orchestrator` adds the endpoint and its error statuses.
- 81b9cc2: The task page's **Walkthrough** tab saves the sections and files that a member marks reviewed, so the marks survive a reload and no other member sees them. `GET` and `PUT /api/runs/:runId/outputs/:name/review` read and replace the calling member's marks on a step output; a save whose stamp isn't the walkthrough's commit returns `409` with `WalkthroughStampMismatchError`.

### Patch Changes

- 8d77fb7: The web UI renders walkthroughs and diffs with `@balade/viewer` 0.22.0, the version of the balade CLI in the worker images.
  
  The viewer reads payload formats 1 and 2. A walkthrough built by balade 0.21 leaves out the base copy of each changed file, and the content of generated files and of files over 256 KiB.
- 5e1cb41: Saving review marks accepts a review state without `pr`, which the balade viewer 0.20 sends for a walkthrough of a spec or plan.
- 0b2b508: The Walkthrough tab of a task no longer repeats the pull request's title and state: it shows the walkthrough's sections and their list, and the size of the diff (files changed, lines added and deleted) beside the tabs. Section titles that wrap keep their icon on the first line. The web UI uses `@balade/viewer` 0.22.0 and the worker images install the balade CLI 0.22.0.
- 7247a02: The Walkthrough tab reads the compiled payload from a walkthrough output's content, `{ payload, source }`, which is the shape that the walkthrough loop writes. It passed the whole content to the viewer, which answered that the data doesn't match the format it reads.
- b11846b: The Walkthrough tab of a task uses the page's whole width, with the section list on the right. The picker of an older walkthrough is on the row of the tabs and shows only for a task with several walkthroughs.
- 6bbff07: On a task page, the **Walkthrough** tab replaces **Files** when the task's pull request has a walkthrough of its head. **Files** stays when the newest walkthrough is behind the head, and when the task has more than one pull request.
- Updated dependencies [6676181]
- Updated dependencies [8885678]
- Updated dependencies [8885678]
- Updated dependencies [96e0008]
- Updated dependencies [8885678]
- Updated dependencies [96e0008]
- Updated dependencies [15641bd]
- Updated dependencies [105f5eb]
- Updated dependencies [81b9cc2]
  - @usine/core@0.9.0
  - @usine/config@0.8.0
  - @usine/engine@0.9.0
  - @usine/github@0.7.0
  - @usine/orchestrator@0.8.0
  - @usine/agents@0.8.1
  - @usine/durable@0.4.1
  - @usine/gateway@0.4.1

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
- 55c75fe: boxd workers run commands over boxd's gRPC `Exec` stream instead of SSH. A boxd worker needs only its API key: neither the boxd account nor the snapshot needs an SSH key, and a boxd worker that still sets `identity_file`, as earlier releases required, loads and ignores it, with a preflight warning that names the file. The executor runs boxd commands in its own process through a new `ExecShell` child host, with one HTTP/2 connection per worker that raises the receive windows, sends stdin in small chunks, and sends keepalive pings. A lost command is a typed `HostUnreachable` error instead of exit code 255. The executor reports an SSH client's exit code 255 as the same error, so a machine that SSH loses during a preflight or preparation check fails with a message that names the host and the SSH client's reason, and the executor no longer pins a proxy host key or refreshes a proxy port for boxd machines.
- 095438d: boxd `provisioner.region` accepts any lowercase region id, with `fra` as the default. The boxd driver finds the region's API endpoint with `ListRegions` on `boxd.sh`, so a worker can run on a boxd deployment in your own cloud account and region. Preflight fails with a `provider` capability error that names the listed region ids when boxd lists no region with the configured id. The worker form suggests `fra` and `nyc`.
  
  If boxd doesn't answer or rate-limits while the driver connects to the region, attempt launch waits and tries again instead of failing the Worker's check, and preflight names the hosts to reach: `app.boxd.sh`, `boxd.sh:9443`, and the region's API endpoint.
- 6aa5e72: boxd workers follow how boxd restores machines. `provisioner.size` is optional and takes any `<vcpu>x<GiB>` size, such as `1x32` on a self-hosted cluster, instead of the hosted sizes only. A restore keeps its snapshot's size, so the setting only asserts it: when it is set, preflight compares the snapshot's vCPU count and memory with it and names the snapshot's size on a mismatch. Without it, preflight accepts the snapshot's size. Preflight logs the snapshot's size in `boxd provisioner verified`. `BoxdSize` is a branded `<vcpu>x<GiB>` string, and the operator view reports a missing size as null. `infra/boxd/build-snapshot.mjs --size` takes the same pattern and puts it in the temporary machine's spec.
  
  Each boxd machine is created with SSH off, since usine runs every command through `Exec`. A boxd worker ignores `provisioner.reuse`: boxd restores a machine in under a second, so every attempt gets a new machine. A stored worker that sets it still loads, and preflight warns that it has no effect and names the worker. The executor's `BoxdProvisioner` has no reuse policy and reports the ignored setting as `ignoredReuse`, `MachineDriver.assign` is optional and absent from the boxd driver, and the boxd client no longer updates labels.
- 539349e: Add boxd as an SSH provisioner with snapshot size and region checks, machine reuse, and gateway tailnet support. Add worker configuration fields and a snapshot setup guide.
- ef7e38b: The web UI shows each harness's mark, in its vendor's colours, before its label: in the agents list and agent page, the harness choices of the agent form and **Settings**, the worker preflight rows, a run's attempt details, the loop page, the **Settings** supervisor value, and the statistics. **Provider connections** shows each provider's mark before its name. Tooltips, Needs attention titles, retry descriptions, the transcript's start notice, and the model chart name a harness by its label instead of its ID. `@usine/core/agent/mark` adds `BrandMark`, a mark's drawings for light and dark backgrounds; `ModelProvider` has an optional `mark`, harness descriptors and `HarnessPresentation` have a nullable `mark`, `GET /api/configuration/capabilities` returns it in `harnessDetails`, and provider connection reports return each provider's `mark`. The orchestrator fills in the mark of a provider that a gateway from before marks reports without one.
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
- beaf1bf: A provider with a static key is added with its catalog entry and the descriptors that use it. The operator connects its key in Settings or with `usine login <provider> --api-key`, and a harness reaches it through the gateway or in a Cloudflare sandbox. The two subscription logins, `claude` and `chatgpt`, stay a closed set, because usine implements each one's sign-in.
  
  - `@usine/gateway`: the admin API connects and disconnects a static key for any provider of the gateway's catalog that accepts one. `PUT /v1/provider-credentials` takes the kind `<provider ID>-api-key`, which gateways up to 0.3.0 accept for the built-in providers, and returns 422 with `UnservedProvider` for a provider that the catalog doesn't have or that doesn't take the credential; `DELETE /v1/provider-credentials/:provider` takes a slot or a provider ID. `GET /v1/provider-credentials` lists every slot of the catalog in `catalog`, with its provider's `id`, `label`, and `accepts`, and the built-in slots in `providers`, which orchestrators up to 0.6.0 read. A connected static key or Claude setup token goes to the upstream that the provider's upstream variable sets. A login is stored under the slot of the catalog's provider that signs in with it, and a saved static key whose provider no longer takes one is ignored with a warning. `provider-credentials.json` keeps the format of gateways up to 0.3.0 for the built-in providers' credentials, so those gateways still read it, and holds other providers' keys under `staticKeys`, which they ignore. `ProviderCredential` decodes to a `StaticKey` or a `LoginSecret`; `credentialProvider` and `loginLlmProvider` are removed, and `providerEntry` and `AcceptedCredentials` are added.
  - `@usine/server`: Provider connections and `usine login` list each provider that a destination serves, with the credentials it takes. Settings shows a provider without a subscription login with only its API key field. `usine login <provider>` takes a provider ID, a slot, or a login name, and lists the destination's providers when the name matches none. A key or a disconnect replaces a local credential whose status can't be read, such as a malformed Codex `auth.json`. The operator API's `PUT /api/providers/key` and `POST /api/providers/disconnect` take a provider by its slot or ID, or by its subscription login as before. Worker routing changes only for providers that the orchestrator's harnesses use. The Cloudflare worker and provisioner forms list the catalog's providers.
  - `@usine/cloudflare`: the Worker serves `<provider ID>.usine.internal` for each provider of its catalog that takes an API key, and sends each request to the upstream of the protocol that serves its path, with the key in that protocol's header. It forwards each route of the catalog with the methods that the route's entry lists, and serves only a provider whose upstreams use HTTPS. A sandbox stores the provider hosts that it registered, and denies each one that the Worker's catalog no longer has. Codex uses the base URL of the provider that the sandbox has a key for. `PROVIDER_HOSTS` is replaced by `sandboxHost`, `interceptionsFor` takes the catalog, `providerRequest` takes a `ModelProvider`, `SandboxSettings` has `providers`, and `ProviderGrant.provider` is a `ModelProviderId`.
  - `@usine/core`: `CloudflareLlmProvider` is removed. `ModelProvider` adds `login`, `passes`, and `sharedUpstream`; `ProviderProtocol` adds `methods` and `allows`; `ModelProviderCatalog` adds `signingIn` and refuses a subscription login that is also a provider ID or slot; and `selectProvider` resolves a provider name.
  - `@usine/config`: a Cloudflare worker's `llm_providers` names any catalog provider that takes an API key.
  - `@usine/executor`: `CloudflareProviderKey.provider` is a `ModelProviderId`.
  - `@usine/agents`: a descriptor that offers the `api-key` route outside a sandbox refuses a provider whose protocols have different upstreams, and `HarnessCredential.apiKeyBaseUrl` gives the upstream they share.
  - `@usine/durable`: Pi's gateway route takes the slot of the first of the Pi harness's catalog providers that serves the model request and has a credential, for both authentication and requests.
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
- 1195c25: A run whose agent's harness doesn't offer its model or reasoning effort fails after one attempt with `ConfigurationFailure`, which names the agent, the harness, and the model. The coordinator reads `UnknownModelError` and `UnsupportedEffortError` from a child as `ChildMisconfigured` instead of an infrastructure failure, so the engine no longer retries it, and a capacity group that the attempt tested stays at capacity for the next waiting run. OpenCode reports a missing gateway slot, an unreachable provider, or a model that it turned off as `PoolUnavailableError`, which stays an infrastructure failure. While the loop's newest run on an item has an unresolved configuration failure of the same agent definition, the loop opens no new run for the item, including for an event that the item queued during that run, and the board shows the item as `ConfigurationHeld` with that run; its card names the agent to edit and offers **Retry**. A sighting with a changed agent opens a run with the current agent, and a queued trigger match takes the loaded definition of its loop's agent at its recheck, also when GitHub can't be read. `POST /api/runs/:runId/retry-with-current-agent` and **Retry with current agent** retry a failed run with its task and the loaded definition of its agent. The run page offers it whenever the agent changed, and the board card offers it instead of **Retry** when the agent changed after a configuration failure, which the desk reports as `agentChangedSinceConfigurationFailure` on `RunFailed`. **Needs attention** names the agent and says that the fix is the agent or the harness on the worker.
- 34f71e5: Conversation answers, run transcripts, and agent questions link what usine knows. A task on the project's board, written `#<number>` or `<owner>/<name>#<number>`, shows as a chip with the task's item mark, title, and status in the colors of the Tasks list, and opens the task page; the chip follows the board, so a task that closes or changes status updates without a reload. A number that no card has opens the issue or pull request on GitHub. A run on the board, written as its ID, shows its state mark and loop and opens the run page; another run ID opens its run page from a plain link. In a code span, a loop, agent, or worker name opens its configuration page, a repository label shows as its badge, and `<owner>/<name>/<path>:<line>` opens that line on GitHub at the commit that the supervisor turn read. A Markdown link to a path that a page of the app matches opens that page in the same tab; other relative links and unknown pages stay text. References in code blocks, tasks in a project the member can't read, and paths outside the turn's source stay text.
  
  `SupervisorMessage` and `Reply` in `@usine/core/conversation` have `sources`, a `TurnSource` with the `repository` and `revision` for each repository whose source the turn read; an answer stored earlier decodes with none. The orchestrator stores the source that each turn mounted on its answer, and the turn's context gives the supervisor the reference forms that the web UI links and the paths of its pages.
- 3f7aea9: The web UI has a supervisor inbox. The conversation icon in the page header opens it over any page and shows how many conversations have unread activity; **Conversations** in the sidebar opens it as a full page. The inbox lists the conversations the member can read by latest activity, with a preview of the last message, the last turn's state while it is queued, running, or failed, and a mark on unread ones, beside the open conversation. A new conversation takes a scope, the instance or a project the member can operate on, and a first message. A conversation shows each turn's text and tool calls while it runs, the answer as Markdown, and queued, failed, and canceled turns, with **Cancel turn** for members who can operate on the scope. A member who can read but not operate sees conversations without a prompt input, and the inbox shows the setup reason while the supervisor isn't ready.
  
  Markdown in the web UI shows an image as a link to its URL instead of loading it, and links only `http`, `https`, and `mailto` URLs.
  
  `GET /api/conversations` returns each conversation with its latest turn, the sequence and a one-line preview of its latest message, its latest activity time, and, for a member, whether it has unread activity, latest activity first. `POST /api/conversations/:conversation/read` moves the calling member's read marker, which never moves back. A failed turn or a message from someone else after the marker makes a conversation unread; the member's own messages don't.
- d7e00bc: Configuration selects what coordinates an attempt. The `coordinator` setting in `usine.yaml` takes `session`, the default, where a Pi parent session coordinates the attempt, or `events`, where the event-driven coordinator applies rules to the attempt's lifecycle events with no parent session. An agent file's `coordinator` overrides the instance setting, and the scheduler resolves it when each attempt launches. Startup, reloads, and saved edits check the parent brain only of agents that resolve to `session`, so an instance whose agents all resolve to `events` starts without a Pi credential and quarantines no agent. Imports, reloads, and saved edits refuse `parent_model` or `parent_effort` in the same agent file or `settings` block as `coordinator: events`, with the field path in the problem. An agent file also accepts an optional `decision` with a `model` and an `effort` for its decision sessions, which run on the agent's own harness; no behavior reads it yet.
  
  `ParentKind` (`pi` or `none`) is now `CoordinatorKind` (`session` or `events`), and `RunSpec.parent` is now `RunSpec.coordinator`, which decodes as `session` for attempts stored without it. A fourth attempt journal migration rewrites a stored `RunSpec.parent` of `pi` or `none` as `session` or `events`. `Agent` adds the optional `coordinator` and `decision` (`DecisionBrain`), and `resolveCoordinator` returns the agent's kind, else the instance setting. `CheckoutRequest.coordinator` carries the resolved kind into the `RunSpec`. In the operator API, `SettingsView.coordinator`, `AgentFileView.coordinator`, and `AgentFileView.resolvedCoordinator` report the setting. The web configuration pages show the coordinator of the instance and of each agent and edit it in the settings and agent forms; an agent on `events` shows no parent model or effort.
- fd52df7: The event-driven coordinator decides a child's report without a reserved marker or a CI handoff with a structured completion when the agent sets `decision`. A report that starts with `[usine:awaiting-ci]` keeps its rule, so the attempt completes with the handoff unchanged. The completion runs once on the agent's harness with the `decision` model and effort, on the attempt's worker and the child's credential route, with no usine tools and no saved conversation (a harness that can't turn its own tools off runs them read-only), and returns one decision: complete, replace the child, or fail the attempt. Its usage counts as a separate session of the attempt, including the usage of a failed completion. A refusal, an invalid answer, a usage limit, a timeout, or a replacement past the child-session budget completes the attempt with the report, as without `decision`, and logs the reason at Warning. An agent without `decision` and every other event keep their rule.
  
  `@usine/agents` adds `workerAdmissionContext` to `/harness`, which returns the placement and credential route of a session of any role on a worker, and the platform-free `/harness/registry` subpath for `Harnesses`.
  
  `@usine/core/ci` adds `handsOffCi`, which tells whether a final answer starts with `[usine:awaiting-ci]`. `ciHandoff` and the coordinator both use it.
- 292f47d: Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node` and `@effect/platform-node-shared` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)).
- 3bbd145: The pages of an agent, a repository, and a role binding open as a form for an instance admin, with no **Edit** button and no read-only copy of the same values. **Save** and **Discard changes** are disabled until a field changes, and **Discard changes** restores the stored values. An agent's page lists its loops and model statistics under the form, and a repository's page lists its project, loops, and labels. Other members read the values as before. The page at `/projects/new` shows **New project** once.
- c8fd720: With `web_pages: essential`, the web UI shows each project's Loops pages: the Flow view, the list, and the loop pages. A project's Settings, with its Access and History tabs, and the Instance pages stay hidden, and loop names link to their pages.
- 650d14a: An orchestrator upgraded before its gateway keeps attempts running. Preflight reads the gateway's provider report: while the gateway reports `anthropic` and `openai` instead of protocol IDs, attempts on its workers call `/anthropic` and `/openai/v1`, and the orchestrator logs a warning once for each worker. The coordinator and supervisor model route reads the same report when it opens, on each credential check, and every two minutes, and uses those prefixes too, as it does for a gateway without the report. After the gateway is upgraded, the next preflight switches attempts to `/anthropic-messages` and `/openai-responses/v1`, and the route switches at its next report read without an orchestrator restart.
  
  `PreflightReport.gatewayUpgrade` and `MachineCheck.gatewayUpgrade` say why a worker's gateway is older than the orchestrator: it serves only the provider prefixes, or it has no provider-credentials admin API. Needs attention shows each such worker as a `WorkerGatewayNeed`, **Gateway upgrade needed**, without blocking its attempts. `GatewayAdmin.providers` returns the reported providers with the path prefixes the gateway serves, and `GatewayAdmin.servesProviderCredentials` checks the provider-credentials route and logs a warning when the route answers with an error other than 404.
  
  When a gateway answers 404 for the provider-credentials route, Settings > Provider connections says that the gateway is older than the orchestrator and names the `@usine/gateway` version that the server depends on. The server logs a provider destination's error when it changes rather than on every poll.
  
  `@usine/core` exports `GATEWAY_LEGACY_PROVIDERS`, `gatewayLlmProtocolOf`, and `GatewayLlmProtocolFromName`, which read a gateway slot's provider name from before protocol slots as its protocol. A harness credential's `gatewayPath` must start with its protocol.
- cb70a0c: A loop can declare `labels` with the label changes that usine applies to the run's item: `on_start` when an attempt starts, before the agent runs, and `on_question` and `on_blocked` when an attempt ends with a question or a blocker. Each change has `add` and `remove` lists. usine applies `on_start` only once the attempt has started, so a run that waits for approval or a worker keeps its trigger label; if GitHub refuses it, the attempt fails with a retryable `InfraFailure` and the agent doesn't start. A refused change on a question or blocker keeps the outcome, and Needs attention names it. A schedule loop can't set `labels`, and an undeclared label logs a warning. The task of such a loop tells the agent that usine moves the item's labels. The loop page lists the changes, and the run page shows them apart from the agent's own changes. `@usine/core/loop` exports `LoopLabelChange` and `LoopLabelMoment`; `@usine/config/loop` exports `LoopLabels`, `labelChangeAt`, and `declaredLabelNames`; `@usine/engine/loop-labels` exports the loop label writer port that engine hosts provide and the loop label records store; the operator API adds `LoopLabelsView`, `LoopLabelsChangedView`, and `LabelChangeFailureView`.
- 53d8927: Breaking: a loop declares its successful ends as named outcomes in `labels.outcomes`, which replaces `outcome_labels` with no compatibility period. Each outcome has a kebab-case name, a required `when` text, and optional `add` and `remove` lists. The agent starts its final report with `[usine:outcome <name>]`, and usine applies the outcome's label changes, records the outcome on the attempt, and the run succeeds. usine appends one line per outcome to the task and leaves it out of the recorded prompt; a loop with one outcome needs no marker. A report without a marker or with an undeclared name, or an outcome label change that GitHub refuses, fails the run with an `AgentFailure` in Needs attention, where the operator picks an outcome to close the run as succeeded, also through `POST /api/runs/{runId}/pick-outcome`. A loop with a `ci` policy can't declare outcomes. A loop file with a non-empty `outcome_labels` fails validation with a message that names `labels.outcomes`, and a stored loop with it is quarantined while the other loops run; rewrite it with `labels.outcomes`. The empty `outcome_labels` that earlier versions exported and stored for every loop is ignored with a warning in a loop file and removed from a stored loop when the store opens. `@usine/core/loop` replaces `OutcomeLabels` with `OutcomeName`, `LoopOutcome`, `LoopOutcomes`, and `markedOutcome`; `StepResult` adds `outcome` and `RunState.Failed` adds `pickableOutcomes`. `@usine/engine` removes `@usine/engine/completion-check` and `Submission.outcomeLabels`, adds the label writer’s `outcomes` method, `RunEngine.pickOutcome`, `Submission.outcomeInstructions`, and `OutcomeLabelsRefusedError`, and drops the `outcome_labels_json` column. `@usine/config` removes `UndeclaredOutcomeLabelWarning`, and `@usine/executor` and `@usine/durable` drop the outcome labels of `CheckoutRequest`, `RunSpec`, and the coordinator context. The operator API removes `outcomeLabels` and `undeclaredOutcomeLabels` from `LoopFileView` and adds `LoopLabelsView.outcomes`, `RunView.pickableOutcomes`, `RunFailureNeed.outcomePick`, and the `outcome` of each succeeded or failed attempt.
- 4ba31b4: **Configuration > Loops** has a **Flow** view that draws the label changes of one project's loops. The flow reads top to bottom: the project's labels are stacked in lane order, each loop's card is below the first label it starts on with a connector from each label it starts on, and a line goes from each of its rows (at start, each named outcome, CI passes, question, blocked), marked by the icon of its kind, down to every later label that usine adds then, or back up a side gutter to an earlier one. A card names the loop, the kind of item it runs on, and its agent as the harness's mark and model, and a row shows the labels it adds in their colors and the ones it removes in grey. Labels without a declared color get distinct accent colors. A label that no loop uses, and one that only people add, says so. Pointing at or selecting a label, a loop, or a line fades everything that isn't linked to it. Selecting a loop opens a drawer that edits all of it: its triggers and condition, its agent and prompt, the label changes of every moment of a run, and its other settings, with the server's check of each field as you type. Selecting a label opens its form on the canvas: an admin can rename it, which also changes every loop of the project that uses it, recolor it, describe it, declare it, or delete its declaration, and a project maintainer can change its lane. **New label**, below the last label, adds one. **Save** writes the changed labels, the project's lanes, and each changed loop with the revision the page read, and keeps an entity that someone else changed as a draft with the conflict; **Reload loop**, **Reload label**, and **Reload lanes** read the newer revision and drop that draft. The page asks before a navigation that drops unsaved changes. Other members see the same view without editing controls.
- 3247872: Compare models per agent by task outcome. `GET /api/statistics` returns `agents`: for each agent that ran an attempt on a task done in the window, the harness and model of the agent's first attempt on each task, with the tasks merged, mixed tasks, tasks right the first time, median review rounds, median time from first attempt to merge, and median tokens and price per task with all loops summed. The agent page and the Statistics section show the comparison.
- 4ba31b4: The sidebar follows the scope of each page. The **Projects** group has one row per project, and the project in the address lists **Board**, **Tasks**, **Loops**, and **Settings** under it; instance admins create a project with **New project** on the group's label. The **Instance** group replaces **Configuration** and has **Agents**, **Workers**, **Members**, and **Settings**. **Settings** has three tabs, **General**, **Access**, and **History**, for a project and for the instance; the session menu keeps **Tokens** and **Sign out**. A project's **Loops** page is at `/projects/<project>/loops`, and its Flow view takes the project from the address instead of a project select. A project's **Access** page lists its role bindings and standing grants, and **Instance > Settings > Access** lists the admin role bindings and the calls that supervisor turns ran. A project's **History** page lists the revisions that changed the project, its loops, its repositories, or its role bindings, and its **Settings** page shows its name, repositories, and lanes. A project's **Settings** page and **Instance > Settings** open as a form for a member who can edit them, with no **Edit** button: **Save** and **Discard changes** are available after a field changes, and a member who can't edit keeps the read-only page. An instance admin registers a repository in **Instance > Settings**, under **Repositories without a project**, then adds it to a project on the project's **Settings** page. The `/configuration/loops`, `/configuration/projects`, `/configuration/repositories`, `/configuration/bindings`, and `/configuration/grants` addresses are removed without redirects. **Labels** has no menu row: declare labels in the Flow view of a project's **Loops** page.
- 07b1f29: OpenCode agents can run models of the OpenCode Go plan through the gateway. Connect the plan's key with `usine login opencode-go --api-key`, or `OPENCODE_GO_API_KEY` on the gateway, and set `model` to `opencode-go/<model ID>`, such as `opencode-go/glm-5.3`. A model ID without a provider stays an OpenAI model. The gateway holds the key, and the worker gets only the caller token and the URL of the gateway's `opencode-go` slot.
  
  - `@usine/core`: the provider catalog adds `opencodeGo`, whose slot `opencode-go` serves `/chat/completions` and `/responses` at the plan's OpenAI upstream, `/messages` at its Anthropic upstream, and `/models/{model}:streamGenerateContent` at its Google upstream, each with the key in that protocol's header. It passes OpenCode's session headers and the Anthropic version and beta headers, and accepts only an API key.
  - `@usine/gateway`: the gateway serves the `opencode-go` slot and returns the plan's error bodies unchanged, so OpenCode recognizes its limits.
  - `@usine/agents`: a `HarnessDescriptor` lists the providers that an attempt API key outside a sandbox doesn't reach in `gatewayOnly`, and returns the others as `apiKeyProviders`. A `HarnessCredential` names the variable of each provider's slot URL in `slots`, which `slotEnvironment` renders for the providers that a gateway holds. A descriptor's `modelNotation` and `providerOf` read the provider of a model, as a branded `ModelChoice`, and `reaches` tells whether a route reaches it; `admitBrain` refuses a gateway-only provider's model outside the gateway route. `catalog.modelProvider` and `catalog.modelGatewayProvider` return a brain's provider, and whether a gateway holds its slot. OpenCode lists `openai` and `opencode-go`, reads the gateway's OpenAI slot from `USINE_OPENCODE_OPENAI_BASE_URL` and the attempt's API key's base URL from `USINE_OPENCODE_BASE_URL`, uses the attempt's API key on a gateway route without a slot of the model's provider, reads the provider of the model in OpenCode's `provider/model` notation, and refuses a provider that it doesn't list with the list in the message. Its session allows only the model's provider, and preflight and launch check the model against that provider.
  - `@usine/cloudflare`: the Worker serves `opencode-go.usine.internal` for a sandbox with the plan's key, and denies it otherwise, as for every catalog provider.
  - `@usine/executor`: a gateway route sets the URL of each slot of a harness that the gateway holds in the variable that the descriptor names, and the attempt's gateway credential kind, credential route, provisioner API key, caller token, and logged slot follow the provider of its model, not the harness's first provider. An attempt whose model's provider slot the gateway doesn't hold gets no caller token, so an OpenCode attempt on the provisioner's `openai` key sends only that key to OpenAI. A provisioner's `api_keys` give an attempt only a key that the harness reaches with one. The gateway upgrade notice lists only the paths that changed with slots.
  - `@usine/config`: configuration admits an agent on a gateway route only when the worker's gateway holds the slot of its model's provider, so it refuses an OpenCode Go agent on a worker whose gateway doesn't list `opencode-go`.
  - `@usine/server`: the agent and worker references document the OpenCode Go provider.
- 053494a: Agents can run on OpenCode: set `harness` to `opencode` and `model` to an OpenAI model ID from OpenCode's catalog, such as `gpt-5.4-mini`. The harness pins `@opencode/cli` 2.3.2 and runs `opencode serve` behind the OpenCode bridge on SSH workers, on an OpenAI API key from the attempt or through the gateway's `openai-responses` slot; local workers, which offer only the host's login, refuse it. Its sessions run the coding agent: they take steering, operator messages, and interrupts, report each message that OpenCode reads, wait for background commands, subagents, and input that OpenCode hasn't read yet, report tokens and cost, end with a capacity refusal on a distant retry, a quota, or a plan limit, and reopen their saved session after a restart. Each session gets its own OpenCode data directory, OpenCode reads no configuration from the checkout except its root `AGENTS.md`, and tool commands run with the worker's environment, not with OpenCode's directories. Preflight checks the OpenCode version and the model on every credential route. OpenCode serves no structured completions, so it refuses decision models, and it doesn't run at the orchestrator, so it refuses the supervisor role.
  
  - `@usine/agents/harness`: the catalog registers `opencode`. A `worker.install` entry takes `method: "launcher"`, and `workerImageInputs(catalog, placement)` returns the packages and tag of the harnesses that run at `placement`, with launchers in `launcherPackages`, which images install without optional dependencies into a prefix of their own. The Cloudflare sandbox image installs only the harnesses with a `sandbox` placement, so it doesn't install OpenCode.
  - `@usine/executor`: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.311-codex-0.172.0-opencode-2.3.2`, which also installs `rg`. It installs OpenCode's launcher into `/usr/local/lib/usine-launchers`, so the launcher fetches only the platform's binary, and its build fails when that prefix holds a platform package. Hetzner workers install OpenCode the same way, and `rg` too.
- c222289: The operator API is available as MCP tools, one for each operator operation, named by its endpoint identifier, such as `approve`. `POST /api/mcp` serves them over Streamable HTTP with the request's bearer token, and `usine mcp` serves them over stdio: with `--origin <url>`, it sends `USINE_TOKEN` to that instance; without it, it serves the running instance of the current folder with the local admin token. A caller lists only the tools that its permissions and operation ceiling permit, and every call runs the operation with the caller's credential, so permission checks and audit apply. A tool takes one object with the path parameters, the query parameters, and `body`. A result is the JSON response text, cut at 100 KB with a note that names a narrower operation. The change stream has no tool.
  
  Device tokens can have an operation ceiling: the operation IDs that the token may call, such as `operator.approve`. `POST /api/tokens` accepts `operations` and an `expiresAt` expiry; `PUT /api/tokens/:id/scopes` replaces the ceiling with an array, removes it with `null`, and keeps it when the key is absent. A call outside the ceiling returns HTTP 403, except reading the session, signing out, and public operations, which need no token. A caller with a ceiling can't give a token operations outside it, and a device token with an expiry can't create a token that outlives it or change the scopes of one. `GET /api/auth/session` returns the ceiling, the token list returns the ceiling and the expiry, and **Tokens** shows both and sets them.
  
  Every operation in `/api/openapi.json` has `x-usine-permission`, the permission it requires: `public`, `read`, `operate`, `maintain`, `admin`, `session`, `tokens`, `local`, or `setup`.
- 1b8a6ff: Operator reads return summaries by default, so that each fits in one MCP tool result. `GET /api/overview` and `GET /api/projects/:project` return each lane's card count without its cards, and leave out project runs and labels; `X-Usine-View: full` returns every card, run, and label. A task read returns the task's items, its lane, `runsTotal`, and its newest runs that fit 10 KB, without comments or commit ranges; `X-Usine-View: task` and `X-Usine-View: full` add them. Task runs are `RunSummaryView` in every representation, so a run's task prompt and result text are on run detail only. A page of lane cards or task runs ends before 20 KB of JSON.
  
  `GET /api/projects/:owner/:repository/items/:item`, the `item` tool, returns the body, comments, and reviews of an issue or pull request on the board as polling stored them, in pages.
  
  MCP tool results are cut at 24 KB, and errors at 10 KB, with a note that says how to read the rest.
  
  The supervisor's model relay forwards `POST /v1/messages/count_tokens` for the configured model through the gateway, and `GatewayModelRoute` has `countTokens`. `usine stop`, `usine restart`, and `usine status` read runs from the `shell` representation of the overview.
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
- 3ef2745: A project's **Settings > History** now lists every revision that changed the project, 50 at a time, where it listed only the project's changes among the instance revisions loaded so far. It includes a deleted role binding that was scoped to the project and a change to a repository that the project had at that revision. `GET /api/configuration/revisions` takes a `project` query parameter that returns those revisions, alone or with `kind` and `identifier`, with the same `before` cursor and the same access rule as the other filters. The supervisor's refusal of a role binding write or a revert now refers to **Settings > Access** and **Settings > History**.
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
- cfd02df: The `coordinator`, `parent_model`, and `parent_effort` keys are removed from agent files and from `settings` in `usine.yaml`. Every new attempt runs on the event-driven coordinator. An attempt that an earlier version started with a Pi parent session keeps that parent when an orchestrator restart reattaches it, and its transcript still shows its parent model.
  
  usine ignores the three keys when an imported agent file or `usine.yaml` still has them, and logs a warning that names them. When usine opens the configuration store, it removes them from the stored settings and agents in one revision with the message `Removed coordinator, parent_model, and parent_effort, which usine ignores`, so no agent is quarantined because of them. Reverting a revision reads the values of earlier revisions without these keys.
  
  Configuration saves, reloads, and startup no longer check a parent model, effort, or credential, so the `coordinator-brains` step and `ValidationTimeoutError` are removed. The configuration pages, the agent and settings forms, and the operator API's `AgentFileView` and `SettingsView` no longer show a coordinator, parent model, or parent effort.
  
  `Agent` drops `parentModel`, `parentEffort`, and `coordinator`, and `resolveParentModel`, `resolveParentEffort`, `resolveCoordinator`, and `DEFAULT_COORDINATOR` are removed. `AttemptContext`, `Submission`, `StepExecution`, and the run snapshot drop `parentModel`, and `CheckoutRequest` drops `parentModel`, `parentEffort`, and `coordinator`. `@usine/orchestrator` removes the `/parent-admission` and `/parent-models` subpaths, `checkCoordinatorBrains`, `coordinatorBrainTimeout`, `registerParentAdmission`, and `ValidationTimeoutRefusal`.
- c60ec85: The Pi parent session is removed. Every attempt runs on the event-driven coordinator, and Pi remains a harness for children.
  
  - `@usine/durable` no longer depends on `@earendil-works/*` packages and drops the `./harness`, `./parent`, `./gateway`, and `./backup` exports. `layer` in `@usine/durable/live` provides `AttemptRuntime` from the coordinator with the SQLite attempt journal and takes no arguments. `layer` in `@usine/durable/testing` provides the coordinator on an in-memory attempt journal with stub children; `fauxParent`, `PARENT_MODEL`, `answer`, `delegate`, `ParentStep`, and `routedRuntimeLayer` are removed. `ParentReported` and `ParentFailed` are renamed `ReportRecorded` and `FailureRecorded`.
  - `@usine/core` removes `CoordinatorKind` and the `coordinator`, `parentModel`, and `parentEffort` fields of `RunSpec`. A stored `RunSpec` that has these keys still decodes. `Started.parentModel` and `Attempt.parentModel` stay for stored attempts; a new attempt has none.
  - `@usine/agents`: the `durable-coordination` capability and the `journaled` role persistence are removed, because no session runs inside the durable journal.
  - `@usine/engine` no longer writes a `Started` envelope's parent model to the attempt.
  - `usine up` no longer opens `.usine/durable.sqlite`, and `usine backup` and an upgrade rollback leave it unchanged. The file can be deleted. An open attempt that an earlier version started with a Pi parent isn't reattached: its checkout is salvaged, it fails as an infrastructure failure, and its run starts the next attempt on the coordinator.
  - The run page no longer shows **No parent session**. It still shows the parent model of an attempt that an earlier version started with one.
- fa97db3: `@usine/core/agent/session` adds `RoleSession`, a session identity with a kebab-case `RoleName` and an optional parent ID, as a third `AgentSession` member. It identifies a session that a role opens through the harness seam outside the parent and child tree. Stored parent and child sessions decode unchanged. The operator API's session schemas accept the new member; no session records it yet.
- 8b6a4b0: Run detail, the configuration, the desk, and pull request files fit in one MCP tool result by default. `GET /api/runs/:runId` returns the run's brief: its attempts with their outcomes and failures, the first 1,500 characters of its task prompt, result message, and newest report, and its duration and usage, without the event payload or the transcript. `X-Usine-View: full` returns the run detail with its transcript, and the transcript cursors of `GET /api/runs/:runId` need that header.
  
  `GET /api/runs/:runId/transcript`, the `runTranscript` tool, returns an attempt's transcript newest entry first, in pages that end before 20 KB of JSON and can end inside a long entry. `GET /api/runs/:runId/text/:part`, the `runText` tool, returns the task prompt, the result message, an attempt's report, or the event payload in pages.
  
  `GET /api/configuration` returns a summary of the configuration entities without prompts, personas, lanes, or preflight results, and `X-Usine-View: full` returns the configuration editor's view. `GET /api/desk` returns the running attempts, stalled items, and recent runs that fit 20 KB of JSON, and `omitted` counts the rest. A pull request files read returns the files from `offset` that fit 20 KB of JSON, with `total` and `nextOffset`, and cuts a single patch that is larger than a page. `X-Usine-View: full` returns every desk entry and every file. A page of configuration revisions ends before 20 KB of JSON.
- 8fa25bb: Sign-in rate limits count each client address separately. Each sign-in operation allows 60 requests per minute from one client address and 600 per minute for the whole instance. The client address is the address of the connection. When that address is in the new `auth.trusted_proxies` setting, such as `[127.0.0.1/32, ::1/128]` for a reverse proxy on the same machine, the server reads the client address from `X-Forwarded-For`. Without the setting, the server ignores the header.
  
  On an instance behind a reverse proxy, the per-client limits take effect only after you list the proxy in `auth.trusted_proxies`. Until then, every client behind the proxy counts as the proxy's address and shares one allowance, so one client can still lock every member out of sign-in.
- c7bd772: SSH workers keep their disks from filling up with worker images. After each image pull, usine removes the other images of the attempt image's repository. It keeps the current image, the most recently built other image, and every image that a container uses. After a rollback, the retained image can be newer than the current image. Cleanup recognizes Docker Hub name aliases and tracks images replaced by mutable tags such as `latest`.
  
  Preflight and each new attempt, before its checkout starts, check the free disk space on the filesystem of the worker's `root` and on the container runtime's image storage. Below the threshold, the check fails with a `disk` capability error that states the free space and the threshold. **Needs attention** shows the error, and attempts wait until a preflight passes. The threshold defaults to 10 GiB; set `min_free_disk_gib` on the worker to change it, or to `0` to turn the check off. An attempt whose check fails before its checkout fails with an infrastructure failure, which usine retries.
  
  When one of usine's own commands on a worker, such as an image pull or a checkout, reports `ENOSPC` or `No space left on device` during preflight or preparation, usine reports the same `disk` error instead of the command's failure. A report from the attempt's agent keeps the outcome that the agent gave it.
- c7f39bc: A CI wait now tells a stalled or incomplete GitHub Actions run apart from red CI, and explains how to recover. At the CI deadline, usine reads the workflow runs on the recorded head even while the checks are pending. If GitHub Actions left a run `queued` or `in_progress`, the timeout message says that Actions didn't finish it and names the run with its ID and link. It tells you to push a commit or to rerun the run once GitHub allows it. A gate job that failed only because jobs it needs stayed queued is incomplete CI, not a failure: the wait ends in **Needs attention** as an infrastructure failure that names the run and the jobs that didn't finish, and it starts no fix. While that run is still going, the wait stays pending, because the queued jobs can still start. usine matches that job by its Actions job ID, so a failed job with the same name in another workflow run, or a failed commit status on the head, still starts the fix loop. A failed job from an earlier attempt of a rerun that is still going keeps the wait pending. When a run is still going or checks are still pending at the deadline, the message also lists the pending jobs with their running times. A run that ran only in part waits while another workflow run on the head is still going, so a later failure in that run still starts the fix loop. At the deadline, the message names every workflow run that didn't run or finish in full.
  
  A run whose CI wait ended this way offers **Apply CI labels** in **Needs attention**. After CI on the same head passes, with every workflow run concluded in full, the action applies the wait's completion labels and marks the failure resolved. While CI on the head hasn't passed, or after the pull request closed without a merge, it applies nothing and shows why. The operator API exposes it as `POST /api/runs/{runId}/apply-ci-labels`, which answers `409` with `CiNotPassedError` until CI passes. When GitHub refuses the workflow-run read, such as on a private repository without **Actions: read-only**, the check state decides alone, as it does during the wait.
  
  `RunState.Failed` from `@usine/core/run/state` keeps the wait's handoff as `unfinishedCi`, and `operatorActions` reports `canApplyCiLabels`. `GitHubChecks.workflowRuns` from `@usine/github/checks` reports the runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records in `failed`, and lists the jobs of each run's latest attempt as `WorkflowJob` records in `jobs`. `CheckFailureEvidence` now lists `checks` as `FailedCheck` records with their `ActionsJobRef`, and `GitHubChecks.failedStatuses` reads the failed commit statuses on a head. `CiMonitor.applyLabelsAfterGreen` applies the labels, and `RunView.canApplyCiLabels` and `RunFailureNeed.unfinishedCiAttemptId` from `@usine/orchestrator/operator` expose the action.
- 324bfed: An attempt's channel no longer needs a Pi parent session to start. `Started.parentModel` is an `Option`: it names the selected Pi parent model, or is `None` for an attempt without a parent session, and a stored `Started` envelope without the key decodes as `None`. The durable relay sends `Started` once the attempt's task records `started` on its durable record, then the Worker notices kept before the start, then session events. A Pi-parent attempt sends the same envelopes in the same order as before. A `Started` without a model clears the attempt's recorded parent model, and the run page's attempt details show **No parent session**. In the operator API, the `parentModel` of a `Started` payload is `null` for an attempt without a parent session.
- 1b04776: Members can talk to the supervisor through the operator API. `POST /api/conversations` starts a conversation on the instance or a project, and `POST /api/conversations/:conversation/messages` queues a turn behind the conversation's earlier turns. A turn runs in the supervisor sandbox and is read-only: it has `read` on the conversation's scope within the current access of the token or session that posted the message, and it stores its session events as they arrive; `GET /api/conversations/:conversation/events?after=<sequence>` reads them. `POST /api/conversations/:conversation/turns/:turn/cancel` stops a turn and keeps its events. After a restart, a turn that was running is `failed` with the `Interrupted` failure, and queued turns run. `GET /api/conversations/status` reports `ready` or `setup-required`. Each change emits a `conversation` change notice. The conversation routes are not MCP tools, and a turn can't call them.
  
  `runSupervisorTurn` takes an `observe` callback that receives each session event as it arrives. A turn reads the source of the repositories in its scope that the member can read.
- 9b83e8f: With `settings.web_pages: essential`, the web UI shows the supervisor inbox, the **Conversations** entry and page, and `?conversation=` while `GET /api/conversations/status` returns `ready`, and switches without a reload when a `configuration` change notice follows a status change. While the supervisor isn't ready, it hides them with the existing conversations, requests no conversations, and `/conversations` shows **Supervisor not ready** with the status's reason and says that an instance admin sets it up at `/setup`. Under `essential`, a permission request offers **Allow once** and **Deny** only, since the page that revokes standing grants is hidden. Setup has an optional **Supervisor** section after **Provider connections** that saves `settings.supervisor` as a configuration revision before **Open usine**, starting from the first agent's brain that the supervisor can use; at `/setup` after setup, it shows the supervisor's status as an icon and a word, **Ready** or **Not ready** with the reason, and changes the supervisor. **Provider connections**, in setup and **Settings**, lists the providers in one panel with one line each: a connected provider shows a green check and the credential's kind, **API key** or **Subscription**, with a subscription's expiry and last refresh behind an info button, and its replace, API key, and disconnect actions are icon buttons with tooltips. The configured supervisor in setup is a row of the same kind, with a **Change supervisor** icon button, and the supervisor's keys in **Settings** sit in a panel. `GET /api/configuration/capabilities` returns `supervisorHarnesses`, the harnesses that saving `settings.supervisor` admits, which `@usine/config/instance` exports as `supervisorHarnesses()`, and the supervisor choices in setup and **Settings** list only those harnesses, by label.
- 338a541: The supervisor runs on an instance without a worker gateway. Its model requests then go through the orchestrator host, which adds the credential of the host's Claude Code or Codex login that local attempts and `usine login` already use, so the quickstart needs no other sign-in; no credential enters the supervisor's container. Without a host credential for the provider of the supervisor's harness, the supervisor's status is `setup-required` with the provider and the fix. The model relay carries the container's requests over the container runtime's exec channel instead of a bind-mounted socket, so the supervisor runs on Linux with Docker or Podman, on macOS with Docker Desktop, and on Windows through WSL2; native Windows isn't supported. The startup check sends a request through the relay from inside its container, so a host whose container can't reach the relay reports the cause instead of `ready`. The host route refuses a provider's redirect, and **Settings > Provider connections** shows the local Codex credential as the supervisor reads it. Pi opens its seat on `host-login`. A `configuration` change notice tells readers to read the status again when the startup check ends and after a local provider connection changes. `@usine/executor/supervisor` exports `ModelRoute`, `ModelRouteError`, `SupervisorRoute`, and `hostModelRoute`, and `GatewayModelError` is now `ModelRouteError`; `@usine/agents/harness` exports the host login locations and `hostCredential`; `@usine/gateway/llm` exports the gateway's request rules and `refreshChatGptTokens`.
- e9c05b3: On an instance with a local worker, the supervisor runs on the orchestrator host, as local attempts run: with the harness's own binary, login, and tools, such as the login that `claude auth login` sets, the local worker's login lock, and no container runtime or usine sign-in. Only instance admins can ask it there: for any other member, starting a conversation or posting returns `409` with `SupervisorNotReady` and the reason "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.", and the inbox shows that reason in place of the message box. Its status is `ready` when the harness passes the preflight that local attempts run, and otherwise names the preflight's reason. An instance without a local worker keeps the read-only supervisor sandbox, and every member who can post asks it as before. Startup logs `Chose where the supervisor runs` with the placement and the reason, `GET /api/conversations/status` returns `placement`, `tools`, and the caller's `refusal`, and setup, **Configuration > Settings**, and the new conversation pane describe the supervisor by its placement. A conversation whose earlier turns ran in the supervisor sandbox starts a new harness session on the host; its messages and events stay. For integrators, `SupervisorSandbox` is now `SupervisorPlacement`, `SandboxRequest` is `SeatRequest`, and `missingCredential` is `brainUnavailable`.
- 011c3f7: A supervisor's permission request appears in the conversation at the place of the call, with the operation, its target, its project, and its arguments. A member whose access permits the operation answers it with **Allow once**, **Allow always for** the project, or **Deny**; an operation outside a project, an operator message, an edit-and-retry, a run-again, and a configuration write offer **Allow once** and **Deny** only. The request then shows who answered and what the call did, and a message from usine lists the outcomes before the supervisor's next turn. **Configuration** > **Standing grants** lists the grants with revocation and the calls that supervisor turns ran.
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
- 6bd82f1: Add an optional `USINE_UPGRADE_BACKUP_HOOK` environment variable to the managed upgrade helper so operators can archive each upgrade backup off-host after the upgraded server becomes ready.
- bd49947: Add the `settings.web_pages` instance setting. With `essential`, the web UI shows every member only Overview without statistics, each project's board and Tasks list, task pages, and run pages; configuration, members, tokens, the supervisor inbox, and statistics are hidden, and their URLs show **Page not shown**. The overview and the Settings view of the operator API carry the value as `webPages`. The operator API and its permission checks are the same with either value.

### Patch Changes

- 7eb9be0: A repeated reset of an answered cycle budget ask now checks `operate` on the project of the ask's repository, so a project operator gets the empty list that an instance admin gets instead of an access error. `CycleBudgets.answeredAskRepository` in `@usine/engine/cycle-budget` returns the repository of an answered ask.
- c99ca54: A child that answered while its background work ran no longer waits without end after that work ends. When a snapshot lists no work and no turn starts within five minutes, the child returns its answer, and its `SessionFinished` event doesn't set `backgroundWaitLimitPassed`. A turn that starts within the five minutes runs to its own answer, and work that runs again keeps the child waiting. With `settings.max_background_wait_minutes` set, the limit sets `backgroundWaitLimitPassed` only if work still runs when it passes. An operator Hold or pause keeps the answer for a Release, as it does at the limit.
  
  Codex and Pi children drop their own inputs, such as the task, that a turn didn't record when the turn ends. An operator message that repeats the task is then read at its own record in a later turn, and Codex no longer sends it again.
  
  The run page shows no "No background work" note for a session whose first snapshot is empty, and a snapshot during a run of tool calls follows the run instead of splitting it.
- 4289b0b: A session reports its background work, the work that runs independently of its current turn, with the session event `BackgroundWorkUpdated` in `@usine/core/agent/session`. Each event replaces the previous snapshot: `work` lists each `BackgroundWork` with its ID, kind (`command`, `agent`, or `other`), and description, an empty list means that nothing runs, and an event without `work` means that the harness doesn't report it. Claude Code children report each change to their background tasks, without ambient watchers, and report the work as not reported after a process restart until the new process lists its tasks. Codex and Pi children report no background work. The operator API's transcript reads return the event.
  
  The wait for background work after an answer, and `settings.max_background_wait_minutes`, now apply in the conversation that every harness adapter shares, so any harness that reports its background work gets the same wait and the same limit. The wait behaves as before for Claude Code children. Its log lines name the session instead of the harness, and name the remaining work in `backgroundWorkIds`.
  
  The run page shows each change to a session's background work as a note, and a warning note when a session returned its answer because its background work outlasted the wait limit.
- bd76008: The board's **Unmapped** lane starts open while it holds an open issue or pull request, so open items without a lane label are visible without opening a rail. Lanes that hold only closed items, and **Unmapped** with no open item, still start folded. The browser remembers the operator's fold choice for each lane of a project.
- b580789: `@usine/config` and `@usine/executor/ssh` no longer export the deprecated `BoatTailnet` alias. Use `ProvisionerTailnet`.
  
  A boxd `Exec` call takes its exit code from the last response only: one without data, or one with a non-zero exit code. A call whose last response is output fails as unreachable, even after an earlier empty response, and a last response that carries output and an exit code keeps both. Error messages stay readable when the boxd credential is empty. A dead `Exec` connection fails within 50 seconds by default.
  
  `infra/boxd/build-snapshot.mjs --no-isolated` builds a snapshot without isolation. A machine restored from an isolated snapshot is always isolated, so a worker's `isolated: false` takes effect only with such a snapshot.
  
  The worker page shows a boxd worker's region, snapshot, size, and isolation, with the default that applies when a setting is empty.
- e10e737: `infra/boxd/build-snapshot.mjs` limits the setup on the temporary machine. When the setup runs longer than 20 minutes, or the minutes that `--setup-timeout` sets, or prints nothing for 5 minutes, the script stops it, logs the egress allowlist that boxd reports for the machine, and fails with the setup's last 20 output lines. apt gives up on a connection after 30 seconds without data, and `apt-get update` and the Tailscale installer run once more if they fail or don't finish in time. The setup prints a line for each failed run, and when a run doesn't finish in time, the script logs the egress allowlist that boxd reports. On an interrupt, in any phase of the build, the script logs `Interrupted; deleting the temporary machine` and deletes the machine at once, or as soon as boxd returns the machine it is creating. The deletion and each egress read go through a new client; on an `https://` endpoint, each opens a new connection instead of reusing one that may have gone idle. After it lifts the machine's egress allowlist, the script waits five seconds, fails unless boxd still reports the allowlist lifted, and logs the second read. Each log line starts with the time.
- 513db6b: When the server stops, it ends open `GET /api/changes` streams before it closes its database. A stream that is open during a restart no longer checks its credential against the closed database, so the shutdown no longer logs `Member store operation failed` at `ERROR`.
- d31f919: An attempt's checkout has remote-tracking branches, as a regular clone does. The executor gives each repository's cached clone the standard fetch refspec, `+refs/heads/*:refs/remotes/origin/*`, when it creates the clone and each time it prepares a checkout from an existing one. In a checkout, `git fetch origin <branch>` now updates `origin/<branch>`, so commands such as `git rev-parse origin/main`, `git diff origin/main...HEAD`, and `git branch --set-upstream-to=origin/<branch>` succeed. Checkouts that share a cached clone share these refs, so when two checkouts fetch the same moved branch at the same time, one fetch can fail with `cannot lock ref`, and running it again succeeds. Preparing a checkout doesn't update these refs, and each checkout's base commit stays in its private ref.
- 4ff30ae: `@usine/agents/child-host` exports `STDIN_ENVIRONMENT_PREFIX`, the start of a remote command line that reads the secret environment block from stdin, and the `HostInput` and `HostCommandOptions` types: a command on a host takes its input as a stream, so an `ExecShell` command no longer buffers a `"pipe"` input without a limit. An `ExecShell` command whose input stream fails reads end of file, also when `endOnDone` is `false`. `@usine/agents/harness` no longer exports `gatewayTokenVariables`, which had no caller.
  
  When an SSH client exits with code 255, the executor logs it at debug instead of as a warning, so a booting machine that preflight or preparation polls no longer logs a warning on each try; the caller that handles the `HostUnreachable` error chooses the level. When the gateway preflight's check of the variables sent on stdin fails with output on stderr, the error's cause keeps the names of the variables that the machine didn't receive and the exit code next to the stderr.
- bfa02ef: A CI handoff that names a closed or merged pull request now fails as an agent failure with the new `PullRequestNotOpen` reason. A CI wait whose pull request is merged or closed before CI passes now ends at once, with no completion labels and no fix; before, a pending wait stayed pending until its timeout. A merged pull request ends the wait as passed. A pull request closed without a merge cancels the run with the new cancel reason `PullRequestClosed`, through the new `CiPullRequestClosed` resolution, so it isn't an agent failure. If CI on a merged pull request's head is already green, the wait passes and applies its completion labels. `CheckSnapshot` reports the pull request's state as `pullRequestState`, and reads a null branch target as the pull request's head instead of failing to decode.
  
  Harvesting compares the pull request's head repository with its base repository by ID, so a renamed repository verifies. A verified handoff also keeps the other pull requests that GitHub's commit-to-pull-request index lists at its head. A detached checkout whose head is only on `refs/pull/<n>/head` reads those pull requests by number instead of waiting on the index. A candidate branch or pull request whose read fails no longer hides another candidate's open pull request. GitHub reads now retry invalid output, like failed reads.
  
  Two new reasons separate failures that were all reported as `GitHubReadFailed`: `GitReadFailed` for a failed `git` read of the checkout or origin, and `VerificationTimedOut` for reads that take longer than 10 seconds. Both remain retryable infrastructure failures. `GitHubReadFailed` keeps the read's error as `cause`.
- c8ea557: A CI handoff that names a merged pull request now fails with "pull request #<n> is merged" instead of "is closed". When a detached checkout's head is only on `refs/pull/<n>/head`, harvesting now also requires the pull request's head on GitHub to be that commit. A verified handoff keeps only the open pull requests from the attempt's repository among the others that GitHub's commit-to-pull-request index lists at its head, so a closed pull request at the same head no longer appears in the run's changes.
  
  `harvestFacts` now requires its `handoff` argument, and `StepExecution.requiresCi` and `CheckoutRequest.requiresCi` have no constructor default, so a caller that forgets either value fails to compile. `retryTransient` accepts a refinement and passes `onRetry` the narrowed failure.
- 589ad7b: A CI wait that times out or ends with partly run CI records an `InfraFailure` whose `cause` holds the CI resolution, pull request number, and head, instead of a copy of the message. The `InfraFailure` reference now states that these CI failures aren't retried automatically.
- f889e77: Retry Codex and Pi usage limits after they reset, as Claude Code usage limits already are. A Codex turn that fails with `usageLimitExceeded` or `rateLimitExceeded`, or with HTTP 429 after Codex's own retries, now fails the session with `AgentCapacityError`, whose `resetsAt` is the latest reset time among the used-up windows of Codex's last rate-limit snapshot. A Codex billing quota, a plan without Codex, or a workspace that is out of credits or at its spend cap still fails the attempt for the operator. A Pi turn that ends on a ChatGPT plan limit, a shared ChatGPT subscription limit, or an HTTP 429 rate limit also fails with `AgentCapacityError`; a plan limit that states its wait resets after that wait. The Pi parent classifies the error that ends its turn the same way, and `@usine/agents/pi/refusal` exports that classifier as `piFailure`. The attempt fails with `ProviderCapacityFailure`, so the run retries after the reset, or after the default capacity delay when the harness reports no reset time, without the operator.
- 7c8458b: A supervisor turn's request of a configuration write states what the configuration editor checks. A loop check names the draft's loop and its project, so a maintainer of that project can answer it, a conversation on that project can request it, and a standing grant can cover it. A loop write with a short identifier names the loop's project and stores the project-qualified identifier. A loop or project write whose project the turn can't read returns `The loop of the call was not found.` or `The project of the call was not found.` and stores no request. A loop write or check with a short name that names no single loop returns `Loop <name> is ambiguous. Use project/loop.` when the turn can read every loop that the name can name, and `The loop of the call was not found.` otherwise, and stores no request. A call whose body doesn't decode as the endpoint's returns `The arguments are invalid:`. In `@usine/orchestrator/operator`, `ConfigurationEditor.resolveWrite` resolves a configuration write's request, and fails with `CallRefusedError` for a role binding write or a revert. `entityRequirement` is no longer exported. `@usine/orchestrator/operator/http` exports `decodeCallRequest`, `isCallOperation`, `isWriteRequest`, and `callParameters`, which replaces `writeParameters`, and `permitsSomewhere` and `needsMoreThanRead`; `operatorPermissions` is derived from the operation declarations, with the same values. The error types of `Operator.pause`, `unpause`, `moveBoardItem`, and `runWorkerPreflight` include only the errors of the lookup that finds their target.
- 7103862: **Configuration > History** groups revisions by day and opens the four latest with their diffs. A **Filter** menu at the right of the title searches entity types and names, so you no longer type an exact identifier, and shows the applied filter as a chip you can change or remove.
- 382836a: Configuration list pages show the create button at the right of the title row, named for the entity, such as **New loop**. An empty list shows what an entry does and the create button. Projects, Labels, and Role bindings are tables with counts, and the first step of the creation form ends with **Continue**.
- ef34505: A configuration save no longer pulls an SSH worker's attempt image. `Executor.preflight` takes an optional `PreflightImage`: `pull`, the default, pulls the image as before, and `defer` checks the image that the machine has, or with `docker manifest inspect` or `podman manifest inspect` that the registry has it. With `defer`, a machine without the image skips the checks that run the image, and the report gives the image as `missingImage` and the harnesses as deferred. The worker preflight of a save or reload, and the preflight of a worker whose connection a revision changes, use `defer`. When the machine lacks the image, the worker takes no attempt after the save until a `pull` preflight, which runs outside the save, pulls the image and checks the image's user ID, the shared caches, Podman's resource enforcement, and the harnesses. Startup, on-demand, and retried preflights still pull. A save doesn't wait for that `pull` preflight or for a retried preflight, but it waits for a startup or on-demand preflight that runs at the same time. A deferred preflight that checked a machine records its container limits and findings.
  
  A save that its client interrupts before the `store` step logs `Configuration save interrupted by the client; nothing was saved` at Info level, with the step that was running. `CurrentInstance.writes` and `GET /api/configuration/writes` list the saves that run now, each with the `save` ID that its client sent with the write, the revision it expects, and its step. The configuration form sends a `save` ID with each save, and when the save takes more than 3 seconds, the form shows the step of that save.
- aabb29f: A configuration save or reload logs `Configuration step finished` with the duration and outcome of each step, from waiting for a running save to applying the revision. The 10-second limit covers the whole coordinator brain check, and a check that doesn't finish in time refuses the save with `ValidationTimeoutError` (HTTP 503) and stores no revision. `usine config` commands that write a revision apply the same limit. `@usine/orchestrator/current-instance` exports `ValidationTimeoutError`, `coordinatorBrainTimeout`, and `checkCoordinatorBrains`, and `@usine/orchestrator/operator/http` exports `ValidationTimeoutRefusal`.
- e8028cb: In a supervisor conversation, the prompt input's button is **Stop** while a turn runs and the message box is empty, and it cancels that turn. With text in the box, the button is **Send**, and the message queues after the running turn. The **Cancel turn** button under a running turn is gone; a queued turn keeps **Cancel turn** on its own row and asks for **Confirm cancel** first. The tool calls between two texts of a turn fold into one line, as in the run reader, that counts failed calls and opens to one row per call. While a turn runs, a line under the fold shows the running call and its subject.
- a1359e0: `usine up --detach` and `usine restart` return only when the new process has started: migrations are applied, configuration is loaded, the admin token is written, and either setup mode serves its routes or runtime startup begins its worker checks and attempt recovery. A start that fails before that point, such as a failed migration, now makes the command fail with the process exit and the last log lines. Until the instance has started, the listener returns HTTP 503 with `Retry-After: 1` for every request, including `GET /api/version`, and startup responses close the connection.
- 5c1ff0a: An `exe.dev` worker is refused with a message that names it and says that this version of usine doesn't run the kind. The configuration store refuses a commit that leaves an `exe.dev` worker in the configuration, and `usine up` refuses a stored one when it starts running attempts. Setup mode, which runs no attempts, still starts. Before, an instance whose workers were all `exe.dev` was told that the worker differed from the other workers. `@usine/config/factory` exports `exeDevWorkerRefusal`, the shared message. `@usine/config/configuration` exports `replay`, which applies stored revisions without this refusal. Replaying stored revisions, for a revert or when the running server applies a new revision, still accepts `exe.dev` workers.
- 76bb0b9: When `usine up`, or a `usine config` command other than an `import` into an empty store, opens the configuration store, it logs `Configuration step finished` for the `read` step, and for the `parse` and `store` steps of an import into an empty store, with each step's `durationMillis` and `outcome`, as configuration saves do. A slow first start now shows which step took the time. `@usine/orchestrator/current-instance` exports `timedStep`, which runs an effect as such a step.
- 44b745c: Fix the Flow view's canvas. **Fit the flow in view** applies at once, shows every label and loop with a margin, and stays beside an open drawer; before, it could zoom on one node after a later click. The canvas opens at its place without a second move. A card that Tab reaches while a drawer is open moves clear of the drawer, and a focused card or row scrolls from under the row at the top of the page.
- f21fd97: `@usine/agents/http-dispatcher` exports `installHttpDispatcher`, which installs the process-wide HTTP dispatcher: HTTP/1.1, CONNECT proxy tunnels, five-minute body and header timeouts, and Pi's global `httpProxy` setting as the default for `HTTP_PROXY` and `HTTPS_PROXY`. `runtimeLayer` in `@usine/orchestrator/runtime` installs it before it builds anything else, so the server's requests use the same proxy and timeouts whether or not the Pi parent loads its models. `loadParentModels` and `harnessLayer` in `@usine/durable/live` no longer install it. A Pi settings file that can't be read or parsed is logged as a warning, and the install log records where each scheme's proxy comes from. When the dispatcher can't be installed, `usine up` names the proxy settings to check, including the lowercase `http_proxy` and `https_proxy`, which take precedence.
- 034a126: Setup and **Configuration > Settings** now report a local Claude Code login that macOS keeps in the Keychain. The status and disconnect commands pass `USER` to Claude Code and set `CLAUDE_CONFIG_DIR` only when the orchestrator has it, which is the environment an attempt's child gets. **Connect Claude** and `usine login claude` also recognize the `https://claude.ai/oauth/authorize` sign-in address that newer Claude Code versions print, so sign-in no longer waits at **Starting sign-in**.
- b9ec633: An attempt container on an SSH worker mounts the SSH user's login files for its harness only when the harness uses that login. When the gateway holds the provider's credential (`llm_providers`) or the provisioner gives the attempt an API key, the container gets no login files for that harness, even when they exist on the machine. Preflight logs, at Info, which login files the worker's containers mount for each harness if the machine has them, and why.
- 54f6235: `usine login` and `usine logout` report an unknown `--target` destination and list the instance's destinations, instead of asking to choose one destination when `--target` was already passed.
- e163a57: In the Flow view, the result of a save shows in the page header in place of **Unsaved changes**, so the canvas doesn't move. The condition, priority, and prompt fields share one searchable list of the item's fields, grouped by object: select **field** under the editor or press Ctrl+Space. The loop drawer no longer has a **Step** field, and its hints are shorter.
- 250f236: A paused loop now starts no attempt: a run that is queued for a worker, waiting for a retry, or approved while its loop is paused waits for the unpause, even when a worker slot frees, and an attempt that already runs finishes. A run of a paused loop leaves its capacity group when its turn comes, so runs of other loops in that group keep starting; an operator retry of a held run that waits for its provider starts its attempt at the unpause. An attempt that a restart interrupted fails before its run is held, and removing or renaming a paused loop resumes it, so its held runs start. `LoopControl.awaitUnpaused` in `@usine/engine/loop-control` waits until a loop is unpaused. The desk lists such a run's item as not moving because the loop is paused, the run page says **Held while the loop is paused**, and the loop's **Pause** and **Resume** controls say what they do to held runs.
- c344a92: An MCP session on `POST /api/mcp` answers only the credential that opened it, and ends after one hour without a request or when the caller's tool list changes. A request for a session that ended or belongs to another credential, including `DELETE`, returns HTTP 404, and the client starts a new session.
  
  The server reads request bodies of up to 4 MiB on every route except GitHub webhook deliveries, which keep their own limit. An operator operation with a larger body returns HTTP 413, and `POST /api/mcp` returns a JSON-RPC parse error.
  
  When a device token's stored operation ceiling names an operation ID that no longer exists, the first request with that token after a start logs a warning that names the unknown IDs. `GET /api/tokens` returns them as `unknownOperations`, and **Tokens** shows them as unknown.
- c8241d7: SSH worker preflight with a container runtime now checks that the SSH user can read the host kernel journal or ring buffer. A missing permission appears under **Preflight findings** on the worker's page, with the fix, and doesn't block attempts. `PreflightReport` and `MachineCheck` have a `findings` field, and the worker configuration and preflight views return `findings`.
  
  A container started again for a reason other than a memory kill now still records the processes the kernel killed before the start. The `dmesg` fallback filters `oom-kill:` lines on the worker instead of sending the whole ring buffer over SSH, the executor reads `dmesg` when a readable journal has no `oom-kill:` line instead of stopping at the journal's `-- No entries --` placeholder, a readable journal with no `oom-kill:` line no longer fails the read when `dmesg` is restricted, the executor logs which kernel log it read, and Podman's cgroupfs container cgroups (`libpod-<id>`) match. Out-of-memory records keep at most `MAX_KILLED_PROCESSES` (20) processes, and their kill count includes the rest; older records keep their first 20 processes.
  
  Attempt outcomes now name the killed-process list with its visible label, so screen readers announce it once. The **First time right** statistics hide the memory-kill line when the window has none.
- 3eccfe4: A remote OpenCode child no longer fails when its bridge is lost during a read of OpenCode's state that runs after a failed steer made the answer due. The read logs the loss and stops, and the child reopens its session on a new bridge, as it does when the loss happens during any other read. A check that started before a restart doesn't answer for the reopened session.
- edf94cf: An OpenCode child whose execution succeeded no longer fails on one read of OpenCode's running jobs, inbox, or active sessions that gets a server error (HTTP 5xx) or no answer within 60 seconds. The runtime logs the failure at Warning and retries it twice, about 1 and then 3 seconds later. If the read still fails, the child fails with a `SessionOperationError` that names the read. Any other failure of the read, such as a 4xx answer or a body that doesn't decode, fails the child at once with an error that names the read. A read that loses the bridge isn't retried: a remote child reopens its session on a new bridge, and a local child fails with the bridge's own error.
  
  A paused OpenCode child whose late steer OpenCode delivered before it answered the steer's post now ends its turn with the successor execution that the steer starts, not with the paused execution's answer. A late steer that OpenCode delivers while the runtime interrupts the paused execution, before a successor starts, was read by that execution, so the paused execution's answer ends the turn.
- 9a85543: A held OpenCode child reports each answer idle once. Before, when the last steer that an answer waited for failed and a read of OpenCode's state then waited for a retry, an operator message could start and finish the next execution in the meantime, and the child reported that execution's answer idle twice.
- 3eccfe4: An OpenCode child whose execution succeeded while OpenCode's inbox listed input returns that execution's answer when OpenCode cancels the input. Before, the child waited without another check.
- eb83984: A session reports each operator message that it reads with the session event `OperatorMessageRead`, which names the message's `OperatorMessageId` and sits in the transcript where the harness reported the read: at once for a message that starts or joins a turn, or at the harness's receipt for a queued one. The operator API's transcript reads return it; the web app's transcript doesn't show it. `OperatorMessageId` moves to `@usine/core/agent/session`; `@usine/core/attempt/channel` still exports it.
  
  The Claude Code, Codex, and Pi adapters share one implementation of receipt matching: each decodes its harness's signals into receipts that name messages by ID, by recorded text, or by count, and the shared conversation decides which messages the session read.
- c403e58: The web UI bundle no longer includes the server-side desk, usage, task, GitHub change, and configuration readers, which made its largest shared chunk about 140 kB smaller before compression.
- 99a7c21: Each operator operation that needs `operate` or `admin` has one declaration in `@usine/orchestrator/operator`: its permission, and how its input gives its target and the scope that the permission is checked on. The Operator's write members check their permission through it. `Operator.resolveWrite(request)` replaces `Operator.callScope(target)`: it resolves a `WriteRequest` without running it and returns its target in words, scope, permission, and the request as resolved, or fails with `CallTargetNotFoundError` when the caller can't read the target. `CallScopeTarget` and `ResolvedCall` are removed. `@usine/orchestrator/operator/http` exports `decodeWriteRequest`, which decodes an operation's input from its path parameters and JSON body with the endpoint's schemas, and the request mappings that the server's handlers use. The error types of `Operator.pause`, `unpause`, `moveBoardItem`, and `runWorkerPreflight` include the errors of finding a write's target. A supervisor turn's call that needs more than `read` is now refused before a permission request is stored when its arguments don't decode as the operation's endpoint decodes them, such as a body with an unknown field or without a required one. The model reads `The arguments are invalid:` and the schema's message. Before, such a call was stored and failed when it ran.
- 91a77fb: The GitHub App's **Workflows: read and write** permission is optional. An installation that withholds it no longer fails discovery, so polling, label updates, and webhook delivery polling run as usual, and attempt tokens with `permissions: write` omit `workflows`. GitHub then refuses any agent push that adds, changes, or deletes a file under `.github/workflows/`. GitHub can also refuse a push that brings workflow changes into a branch, such as a merge of the base branch after a workflow changed there, so a fix or rebase run on such a branch fails until a person updates the branch. An installation that grants the permission gets the same tokens as before. usine reads the installation's permissions before it mints each `write` token, so granting or removing Workflows later applies to the next token, including the hourly renewal inside a running attempt, without a restart; `read` tokens never include `workflows` and mint without that read. In `@usine/github/github-app`, `REQUIRED_REPOSITORY_PERMISSIONS` no longer lists `workflows`, `APP_REPOSITORY_PERMISSIONS` lists every permission the App requests, and `Installation.workflows` records whether the installation grants it.
- 6d11dc4: **Page not shown**, the page that the web UI shows for a page hidden by `web_pages: essential`, now has one sentence that names the setting and the `usine config edit settings instance` command. It no longer lists the essential pages or explains the line to change.
- a38a607: The coordinator brain check of a configuration save, reload, or start checks the credential's login once per provider, however many agents, parent models, and efforts use that provider, and still names each refused agent. When Pi selects the parent model, it lists the available models once per check, not once per agent. The 10-second limit covers the whole check, and for `usine config` commands it also covers loading the parent models, so a slow load refuses the write with `ValidationTimeoutError` and stores no revision. `@usine/durable/parent` adds `sharedParentAnswers` and an optional `answers` argument to `resolveParent`.
- 589ad7b: `GitHubChecks.pendingDetails` takes a `historyDeadline` and returns a `PendingCheckReport` instead of an array of `PendingCheck` records. The report lists running jobs before queued ones and counts in `omitted` the pending checks after the first ten. When no check run is pending, it lists the head's pending legacy commit statuses. Duration history reads stop at the deadline or at the first rate limit and keep the durations already read, so a slow history read no longer discards the job list. The baseline for a job's previous duration now comes from the latest successful run of the same workflow and event.
  
  The CI timeout diagnostic now reads "has been running for 31 min; its last successful run took 6 min" instead of quoting GitHub's `in_progress` status, states when a running job has no recorded start time, and says how many pending checks it leaves out. When the diagnostic read fails, its warning log includes the failed GitHub operation and message.
- 3446d4e: The **Project not found** page no longer says that the repository is missing from `repos` in `usine.yaml`. On a board or task list, it names the project ID from the URL. On a legacy `/projects/<owner>/<name>` URL, it names the repository that no project includes; when the first segment is an existing project ID, the page reads **Page not found** and names the project and the unknown page. A run URL whose run belongs to another project shows **Run not found** and names the run and the project from the URL. The other pages point to **Configuration > Projects**, where admins manage projects.
- 04ea8c3: A stored loop that the configuration store quarantines can be read and rewritten. `GET /api/configuration/entities/loop/<project>%2F<loop>`, `usine config edit loop`, and the editor in **Configuration > Loops** return its stored text as a loop file, with the failure that quarantines it in the new `quarantine` field of `ConfigurationEntityView`. A write to the loop is a change of the stored loop: the revision records the stored value as `before`, and the loop keeps its paused or running state instead of starting paused like a new loop. `QuarantinedLoop` is a union of `QuarantinedLoopFile`, a loop file that failed to load, and `QuarantinedStoredLoop`, a stored loop with its entity. `quarantinedStoredLoops` returns the stored ones, `storedEntities` returns the loaded entities with the quarantined stored loops, and `formatQuarantinedLoop` in `@usine/config/folder-codec` formats a stored loop without the rules that quarantined it. `usine config import` keeps a quarantined loop that the imported folder doesn't contain and logs that it kept it. **Configuration > Loops** lists a quarantined project loop by its loop name, `project/loop`.
- 514f9e3: Compile the web UI with React Compiler for automatic memoization. Add compiler coverage and lint checks for manual memoization and unexplained effects.
- 4e2cbe7: A task chip in a conversation, a run transcript, or an agent question shows the issue or pull request that the text names. In a sentence, it cuts a long title to keep the sentence readable and shows the title in a tooltip. In a table cell, it shows the mark, the number, and the status mark. The status is never cut. A Markdown table that is wider than its column scrolls sideways.
- bd90db7: `usine up` now refuses an instance folder in the macOS temporary folder, which the process sees under `/private/var/folders`, unless you pass `--allow-volatile-instance`. The volatile-folder check also refuses a folder under the real path of a `$TMPDIR` that is a symlink.
- bd90db7: `usine up` refuses an instance folder on a Windows drive mounted by WSL, such as `/mnt/c`, and says to create it in the Linux home directory. On such a drive, file modes don't hold and SQLite's write-ahead log isn't safe.
- 186e8f6: A configuration save or reload that worker preflight refuses leaves each worker's recorded preflight as it was, as it leaves the running configuration. A worker's checks, and the state that the overview and the desk show, count only the harnesses of the running configuration's agents. An on-demand preflight drops the stored result of a harness that no saved agent uses.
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
- 5af5e6b: The server compresses the web UI's files and the operator API's JSON responses with Brotli or gzip when the request accepts it. The build writes Brotli and gzip copies of the web UI's text files, and the server sends the copy that the request accepts. JSON responses of 1,024 bytes or more are compressed when they are sent. Conditional reads return a weak `ETag` that holds for every encoding. Event streams and `Cache-Control: no-store` responses stay uncompressed.
- eb58cad: Configuration checks, worker preflight, and coordinator startup admit brains through role declarations. A refusal names the missing capability, placement, or credential route with the harness's reason. For example, a Pi child placed on an SSH or container worker is refused with "Pi runs its tools in the orchestrator process and supports only local children".
- 20936ea: In setup mode, `usine up` answers every request from the moment it accepts connections. Before, a request that arrived after the port opened but before the routes were installed never got a response. Until startup finishes, `GET /api/version` returns the running release and other requests return HTTP 503 with `Retry-After: 1`, as in runtime mode.
- 96be6a0: When span export is off, the startup log line tells you to set `tracing.otlp_url` in the instance settings instead of in `usine.yaml`.
- c0d5593: `usine up` opens its listener right after it takes the instance lock and keeps the port until it exits. Before, startup checked the port by listening on it and closing it again, and a connection accepted in that window was reset. When setup completes, the listener keeps the port and returns startup responses until the runtime routes are installed.
- 738c15c: Startup recovery stops tracking a finished attempt whose machine and checkout are both gone, so later starts skip it instead of visiting it at every start. `Executor.recover` and `StepExecutor.recover` now return `RecoveredLeftovers` from `@usine/core/attempt/salvage`: `gone` when neither the attempt's machine nor its checkout is left, otherwise `found`. When a recovery returns `gone` for a closed attempt, the engine sets its `leftoversDiscardedAt` after recording the attempt's comments, through the new `RunStore.discardClosedAttempt`. Open attempts and attempts whose recovery failed stay tracked. Startup logs one summary per configured worker with the attempts visited, kept, and discarded. The per-attempt lines "Resolved retained SSH machine for attempt recovery", "The Attempt's machine is gone", and "The Attempt's sandbox is gone" are now logged at debug level.
  
  The first preparation on a remote worker after a start no longer warns about the checkouts of attempts that are being reattached: the attempt that started the sweep, and each attempt whose parent task `isLive` reported live. The sweep logs the remaining paths under `attempts/` as one warning with their count, and the paths at debug level.
- eb60495: Startup recovery stops tracking a finished attempt whose checkout is gone from the long-lived machine of an SSH or exe.dev worker, so later starts skip it. Before, `recover` returned `found` whenever the worker's machine answered, and every start visited each attempt the worker ever ran. A machine created for one attempt still counts as a leftover until it is deleted. The per-worker summary "Startup checkout reconciliation finished on a Worker" now splits `kept` into `kept` (leftovers found or kept on the worker), `failed` (reconciliation failed), and `empty` (still tracked, with nothing left on the worker).
  
  On an SSH worker, that recovery also removes the attempt's saved connection record, even if another attempt's cleanup failed on the same machine, and logs that removal at Info. Each attempt that startup keeps tracking now logs why at Info.
- 1eddd3d: Wait for a Claude usage limit to reset instead of ending the run as blocked. A Claude Code turn that ends on a usage limit (`rate_limit` or HTTP 429) or another capacity refusal now fails the session with `AgentCapacityError` instead of returning the error text as its answer. The attempt fails with `ProviderCapacityFailure`, whose retry starts no earlier than the reset time from Claude's last rejected rate-limit report. A child's capacity report replaces the Pi parent's own blocker, question, or failure report.
  
  `ProviderCapacityFailure` and `AgentCapacityError` have an optional `resetsAt` field, and `pendingProviderRetry` waits for it. The durable testing stub has a `limit` method that ends a child with a usage limit.
- b5d2259: A supervisor that runs on Codex answers its turns. Each turn used to stop before Codex started, because the input schema of every operator tool without a required parameter, such as `overview` and `workers`, had a `required` key without a value, which isn't JSON, so usine couldn't pass the tools to Codex. These input schemas now leave `required` out.
- b5d2259: A supervisor turn that stops on an unexpected error shows **Failed** with "The supervisor stopped on an unexpected error. The orchestrator log has the cause.", and the conversation runs its next queued message. Such a turn used to show **Running** until the orchestrator restarted. The orchestrator logs the error line `Supervisor turn died`, whose `defect` and `message` fields name the error, and the `Conversation worker stopped` line has `error` and `message` fields and the full cause as text.
- 4faa2c7: A provisioned machine on a tailnet checks that it reaches the gateway up to three times, 13 seconds each, with 3 seconds between tries, before usine deletes the machine. A boxd machine reaches the gateway only through Tailscale's relays, so the first request after a join can time out while the relay path comes up.
  
  When a check fails during machine creation, the worker's preflight shows the failure until a machine creation succeeds. That success now restores the worker's earlier preflight result on **Workers** and in `/api/desk`, instead of leaving the worker `Failed` while attempts run on it.
- 48c659f: The upgrade helper downloads the target version into the npm cache before it stops the server. When the registry answers `E404` or `ETARGET`, the helper retries the download up to three times, 60 seconds apart, while the server keeps running. If the download fails, the helper records a failed upgrade that says the server and packages were not changed, and the server keeps running. After the stop, the helper installs from the npm cache, so the server is no longer stopped while the registry makes a new archive available.
  
  When the helper records a failed upgrade while the server still runs, after a failed download, space check, or backup, the server resumes attempt admission without a restart. **Settings** shows the recorded reason. Automatic mode doesn't retry the failed version, but it requests the next newer version.
- ab62a30: A configuration write whose coordinator brain check runs out of time answers HTTP 503 instead of 504, so the UI receives the `ValidationTimeoutError` refusal through Cloudflare Tunnel, which replaces an origin 504 with its own error page.
- b1b75bd: A child's wait for its background work now ends only for the answer that started it. When a later answer replaces an answer that waits, such as an idle report under a Hold, the earlier wait's timers stop. Before, the earlier wait's grace period could return a later answer while its work still ran.
  
  A held child that last reported idle now emits `SessionResumed` when an operator message starts its turn, even if a later answer that waits for background work replaced the idle report. The run page then shows the child working instead of waiting for input.
  
  A turn end no longer drops an own input that the harness holds for its next turn. An operator message that repeats that input stays unread until the harness records it.
  
  The run page shows the "No background work" note for a child's first loaded snapshot when the rows from the child's start aren't loaded, because the work that the snapshot ended can be on an earlier page.
- cc68bc8: Web UI messages that named `usine.yaml` now name the **Configuration** page where admins change the setting. A missing worker, a paused worker, a worker that is no longer configured, and an empty **Worker utilization** block point to **Configuration > Workers**. A missing repository points to **Configuration > Repositories**. Undeclared loop labels and a repository's **Labels usine creates** section point to **Configuration > Labels**.
- 1e1afd1: Keep web controls consistent through shared component variants. Use shared buttons for filters, usage details, the mobile run outline, and load-retry actions.
- Updated dependencies [7eb9be0]
- Updated dependencies [6b7ec62]
- Updated dependencies [c99ca54]
- Updated dependencies [4289b0b]
- Updated dependencies [2cc7a34]
- Updated dependencies [f8f311c]
- Updated dependencies [2b3ac6b]
- Updated dependencies [b580789]
- Updated dependencies [55c75fe]
- Updated dependencies [095438d]
- Updated dependencies [6aa5e72]
- Updated dependencies [539349e]
- Updated dependencies [ef7e38b]
- Updated dependencies [fe7ceaa]
- Updated dependencies [beaf1bf]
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
- Updated dependencies [7c8458b]
- Updated dependencies [1195c25]
- Updated dependencies [ef34505]
- Updated dependencies [aabb29f]
- Updated dependencies [34f71e5]
- Updated dependencies [3f7aea9]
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
- Updated dependencies [292f47d]
- Updated dependencies [e8003db]
- Updated dependencies [5c1ff0a]
- Updated dependencies [76bb0b9]
- Updated dependencies [8b21328]
- Updated dependencies [d159025]
- Updated dependencies [650d14a]
- Updated dependencies [bab0b4f]
- Updated dependencies [c0621d1]
- Updated dependencies [a651eed]
- Updated dependencies [eb83984]
- Updated dependencies [fa97db3]
- Updated dependencies [0d63891]
- Updated dependencies [f21fd97]
- Updated dependencies [cb70a0c]
- Updated dependencies [53d8927]
- Updated dependencies [250f236]
- Updated dependencies [c8241d7]
- Updated dependencies [3247872]
- Updated dependencies [93bb829]
- Updated dependencies [3eccfe4]
- Updated dependencies [edf94cf]
- Updated dependencies [07b1f29]
- Updated dependencies [053494a]
- Updated dependencies [9a85543]
- Updated dependencies [3eccfe4]
- Updated dependencies [23e2eb8]
- Updated dependencies [d185132]
- Updated dependencies [08de94f]
- Updated dependencies [bc20270]
- Updated dependencies [eb83984]
- Updated dependencies [1b8a6ff]
- Updated dependencies [5698969]
- Updated dependencies [99a7c21]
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
- Updated dependencies [186e8f6]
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
- Updated dependencies [c7bd772]
- Updated dependencies [c7f39bc]
- Updated dependencies [324bfed]
- Updated dependencies [20936ea]
- Updated dependencies [738c15c]
- Updated dependencies [eb60495]
- Updated dependencies [5ae7631]
- Updated dependencies [6a42cb3]
- Updated dependencies [1eddd3d]
- Updated dependencies [1b04776]
- Updated dependencies [9b83e8f]
- Updated dependencies [338a541]
- Updated dependencies [e9c05b3]
- Updated dependencies [7bc55d5]
- Updated dependencies [4aebd77]
- Updated dependencies [33bab87]
- Updated dependencies [c5be05b]
- Updated dependencies [ce404bf]
- Updated dependencies [b5d2259]
- Updated dependencies [4faa2c7]
- Updated dependencies [4a83af0]
- Updated dependencies [eb83984]
- Updated dependencies [a01a0fa]
- Updated dependencies [039daa4]
- Updated dependencies [ab62a30]
- Updated dependencies [b1b75bd]
- Updated dependencies [bd49947]
  - @usine/engine@0.8.0
  - @usine/orchestrator@0.7.0
  - @usine/durable@0.4.0
  - @usine/agents@0.8.0
  - @usine/core@0.8.0
  - @usine/config@0.7.0
  - @usine/gateway@0.4.0
  - @usine/github@0.6.0
  - @usine/expression@0.7.0

## 0.6.0

### Minor Changes

- 25728fa: Allow a boolean CEL condition to require approval per run. Save and display the
  approval decision, require approval when evaluation fails, and validate conditions
  in the loop editor and configuration API.
- a1c0d36: Add durable CI waits for developer and fix loops. Agents can end after pushing, freeing their worker slot while usine observes checks on the recorded head. Green applies recorded labels, red starts a budgeted fix loop with failure diagnostics, and silent checks time out into Needs attention. The run page and board link to the waiting PR's checks.
- d0900a3: Update web screens from server-sent change notices. Add conditional reads, scoped screen queries, optimistic board moves, and paginated, virtualized history.
- 13bdef9: Guide first-run setup through GitHub App creation, credential recovery, installation, and first-admin sign-in. Save App and OAuth secrets atomically with mode 0600, support existing credential files, and initialize empty instance configuration in the database.
- 9290433: Define harness metadata in one platform-free catalog. Configuration validates registered harness IDs, workers share credential and login requirements, and operator clients receive labels and resume commands through the capabilities API. Harness IDs are branded strings, and Codex pricing reads the descriptor’s bundled rates. Existing launch, authentication, and version policies are unchanged.
- ed7f079: Support macOS LaunchAgents for orchestrator lifecycle commands and managed upgrades. The launchd upgrade job uses the shared install, readiness check, backup, and rollback helper. Document plist setup, login requirements, power settings, and Tailscale Serve.
- 4f87593: Add project roles and revisioned role bindings, enforce API permissions, and filter project data by access. Add token permission ceilings and controls for bindings and token scopes. Attribute local API writes and configuration CLI revisions to local admin. Existing members retain instance admin access through a one-time migration.
  
  Authorize run actions and cycle-budget resets against the repository’s current project, including after a repository moves. Refresh the configuration revision after writes and stale-revision failures so later writes use the current revision.
- 6316707: Connect Claude and ChatGPT from setup, Settings, or `usine login`, with subscription and API-key options. Save completed logins on the configured gateway or in local harness storage, show credential metadata, and replace or disconnect credentials without manually transferring files.
- a7bd195: Add an exact browser origin allowlist with credentialed CORS and security headers on all server responses. Configure additional origins in `auth.origins` and restart; loopback browser origins now require an explicit entry unless they are the canonical server origin. Document public HTTPS deployment with Caddy, Cloudflare Tunnel, and Tailscale Serve.
- 294ebdd: A queued CI fix takes approval, agent, models, permissions, CI policy, outcome labels, and `max_cycles` from its loop's current configuration when its run opens. Its prompt and failure evidence stay as recorded. Current settings also apply when a GitHub read error or recheck timeout permits admission. Approval expressions use the saved event payload. The generated CI handoff instructions follow the current CI policy.
  
  When a CI fix and a trigger match wait on the same loop and item, the newest event that passes its recheck opens the next run and supersedes older events. A CI fix that does not match is revoked on its own before the next candidate is rechecked. A trigger mismatch revokes the queued trigger matches together and preserves CI fixes for their own rechecks. A missing item revokes the whole queued group. Reconciliation no longer rechecks CI fixes queued behind a running attempt.
  
  The cycle budget reset response lists the CI fix events it replayed in `replayedCiFixEventIds`. A failed run in Needs attention links to the newest admitted CI fix run that has not been canceled or revoked.
  
  Breaking API changes:
  
  - `TriggerCondition.recheck` returns `TriggerRecheck.Matches({ submission })`, `TriggerRecheck.NoLongerMatches()`, or `TriggerRecheck.ItemGone()` instead of a string. Custom adapters must return the tagged result and include the submission for a match.
  - `RunReader` implementations must provide `ciFixRuns(sourceRunIds)`, which maps source run IDs to their newest admitted CI fix run IDs.
  - `CycleBudgets.reset` returns the replayed CI fix event IDs, or an empty list for a repeated answer.
  - `POST /api/cycle-budgets/reset` returns `{ replayedCiFixEventIds: string[] }` instead of `{ ok: true }`. Update clients to read the new response.
- 7c58461: Add opt-in machine reuse for Boat and Hetzner SSH workers with `provisioner.reuse: { attempts: 5, max_age: 2h }`. Reuse requires Docker, successful cleanup, gateway attachment revocation, and preflight before each assignment. Machines retire at the attempt or age limit and when their worker connection is removed.
  
  Show machine assignment counts and age on the overview and worker page, and persist daily machine-start counts for statistics.
- 69ba086: Collect typed JSON step outputs from attempt checkouts, preserve them across restarts, and store gzip bodies separately from run results. Run evidence includes output refs. Output collection enforces file-size, count, envelope, and pinned-commit limits, and excludes `.usine/` from commits and salvage.
- 81330c9: Show whole pull request and recorded attempt changes on task pages with collapsed file diffs, change counts, and CI and review state. Add a project-scoped files API and commit-based caching, with explicit reporting for missing and truncated GitHub patches.
  
  Keep recorded attempt changes available after failed or canceled CI waits, including when a later retry succeeds.
  
  Backfill older comparisons only when their producing attempt is identifiable, and let each attempt's completion replace an existing backfilled result.
  
  Classify generated files by path to avoid marking hand-written files whose patches mention generated-file markers.
- 50ab3dd: Run preflight on an idle worker from Configuration > Workers or `POST /api/workers/:worker/preflight`. Checks refresh the worker's stored results, scheduling availability, and Needs attention without a restart. Busy workers return a typed refusal.

### Patch Changes

- 6a1cf79: Run SSH attempt containers with memory-backed `/dev/shm` and `/tmp` storage. Configure their capacities per worker with `container.shm_size_mib` and `container.tmpfs_size_mib`; each defaults to 2048 MiB and is capped at the container memory limit.
- d0900a3: Keep runs on paginated cards out of Runs without a card. Refresh run details after configuration changes so agent definition warnings stay current.
- e0cedc8: Classify pending CI deadlines as infrastructure failures and report running jobs with elapsed times and previous successful durations when available. Bound diagnostic reads so a stalled request cannot prevent timeout settlement.
- 6e60662: Brand Schema records and errors so TypeScript callers construct or decode validated values. Compose decoding with Effects and report invalid input through existing operation error channels. Keep formatting helpers pure and treat internal encoding failures as defects. Configuration and HTTP JSON formats remain unchanged.
- 7e39460: Retry transient GitHub polling responses, including CI check and log reads, up to twice with jittered backoff and warning logs. Report GitHub request failures in Needs attention after three consecutive failed repository poll cycles, including deferred snapshots and CI observations for repositories removed from configuration, and clear them after a successful cycle. Preserve failure counts and existing alerts while open-issue checks or label requests are rate-limited. Retry warnings include the operation and error tag, with the response status for HTTP failures.
- df0bd8f: Log child blocker and question reports at Info with their report kind across Claude Code, Codex, and Pi. Keep harness and infrastructure failures at Error.
- 5c3a684: Report provider refresh capability and explain Claude setup-token expiry and manual replacement in Settings. Preserve reported OAuth dates and accept older gateways without refresh metadata.
- 01467e3: Reduce overview responses with compact board run summaries and a bounded recent run list. Preserve all board cards, task totals, and Needs attention entries. Load complete board run history when its menu opens.
  
  Read polling metadata without prompts, results, or comments. Select current board runs with SQL windows and aggregate historical counts, timing, and loop states in storage.
- 153d3ea: Return run and attempt summaries from overview, board, and desk reads to reduce polling response sizes. Read run or task detail for prompts and result messages. Board and stalled-item Run again actions load the saved task on demand.
- deb1dc3: Remove the separator above configuration diff headers, align History revision buttons, and show repository initials while avatars load.
- d0900a3: Keep live screens updating during sustained activity by completing ongoing reads and coalescing subsequent refreshes.
- 8c079aa: Route coordinator model requests through the instance's first configured gateway with a caller token. The orchestrator host needs no provider login when a gateway is configured. Check coordinator gateway credentials at startup and keep usage in the API-key or ChatGPT plan pool. Expose the gateway model route for orchestrator-hosted runtimes.
- c80354d: Create a runtime folder with `npm create usine@latest <folder>` or `pnpm create usine <folder>`. Install an exact-pinned server with a lockfile and a commented environment template, then start GitHub App setup with the local `usine up` command. Linux service startup accepts folders without a bootstrap configuration file.
- a29a3d7: Apply role binding changes to existing browser sessions without another sign-in. Preserve device token scope ceilings and limit scope editing to device tokens.
- d0900a3: Fetch current worker state when opening Workers, and show Project not found when a refresh detects that an open board or task list's project was removed.
- ece60a9: Resume following transcript activity when the browser delays scrolling after wheel input.
- 8d28709: Expose operations without arguments as Effect values in engine, GitHub App, and attachment services. Run them with `yield* service.operation`. Backup operations require `FileSystem` and `Path` from the application's platform layer.
  
  Use schema-backed errors and schema predicates, preserve typed failures during selective recovery, and compose services in their owning scopes. Sandbox errors expose `sandbox` in TypeScript while preserving the JSON `name` field.
- e007d09: Use explicit finite number schemas for numeric fields and update the operator API schema. Apply Effect's safe rewrites for schema construction, decoding, and layer composition.
- 0a6e691: Back up both SQLite databases before managed upgrades and restore them with the previous package when an upgrade fails. Measure API health checks over 180 elapsed seconds and stop the service if rollback fails.
- dba9075: Support gateway credentials over Tailscale on long-lived SSH workers. Set `tailnet.gateway_address` with a gateway; preflight configures gateway access through passwordless sudo, and attempts use direct internet egress.
- 236290b: Report attempt image presence, image inspection and pull durations, and container startup timings on SSH workers. Warn when a provisioned machine's snapshot lacks the image. Show Preparing the attempt image while the machine runs preflight and prepares its shared caches.
- 5d1254b: Send the coordinator's tool declarations, including `subagent`, on ChatGPT plan models routed through a gateway. The gateway request no longer drops them when it moves the system prompt into `instructions`.
- 12c3921: Check harness capabilities by role, credential route, and placement with one admission policy. Configuration and preflight refusals identify the missing requirement and adapter reason. Validate parent models, efforts, and credentials before accepting configuration imports, reloads, or saved edits. At startup, quarantine agents with refused parent brains and their loops in Needs attention while keeping the server available. Restore them after a corrected reload.
- 548e6b7: Register harness preflight and launch through `Harnesses` on `@usine/agents/harness/node`. Registration rejects incomplete descriptor/runtime pairs and duplicate IDs. Gateway, injected-key, and Cloudflare preflight use the registered runtime with their credential route. Refusal messages name the harness and its installation location, mention a login only for host-login probes, and retain sandbox-image guidance for Cloudflare. Successful binary probes log the installed version.
  
  Replace the three harness-specific backend tags with `ChildBackend`, and rename the single-harness layers to `claudeChildLayer`, `codexChildLayer`, and `piChildLayer`. Replace `ClaudeLoginLock` and `claudeLoginLockLayer` with `HostLoginLock` and `hostLoginLockLayer`; `withLock` takes the harness ID before the worker and machine. Share one lock layer between the executor and attempt runtime.
  
  `preflight` accepts a `ProbeTarget` and requires the injected `Harnesses` service. Build the registry once with the process spawner and shared `HostLoginLock`, then provide it to the executors and durable attempt runtime. Registration errors remain typed until the server reports a startup failure. It returns capability gaps as readiness reports and fails on transport errors or timeouts. Custom `HarnessProbe` wrappers forward the worker and machine context in their second argument.
- 1c981c9: Scope child environments and forwarded credentials to the launched harness. Saved child continuations exclude credential routes and billing metadata, and resolve the current credential kind at every launch. Refuse moved homes and changed Codex model provider IDs before starting another turn.
  
  Add harness-owned login variables, continuation mismatch errors, and `HarnessSession.modelProvider`. Coordinator credentials use the shared `CredentialRoute` values through `credentials.route`. Cloudflare's `harnessEnvironment` accepts an `Option<Harness>` to select provider wiring or the base command environment.
- 2482038: Speed up run history, board reads, and CI wait reconciliation with runtime store indexes.
- 82b55aa: Show a dismissed cycle-budget entry again when a later event is blocked on the same item, and display the most recently blocked loop. Preserve dismissals during repeated polling of the same blocked events and keep the ask's reset identity unchanged.
  
  Add `CycleBudgetBlock`, `CycleBudgetAsk.blocks`, `recordBlock`, and `blockedLoop` to record the latest refused event per loop. Older asks decode with an empty block list.
- d0900a3: Restore moves from paginated board lanes and automatic access after a role binding grant. Refresh task details when labels or merge conflicts change on any linked item.
- 1f12974: Apply webhook mode and URL changes and add Cloudflare workers without restarting the orchestrator. New Cloudflare workers resolve credentials and register a client before preflight; existing clients remain unchanged. A refused addition of a never-accepted worker releases its client, so a corrected revision can add the worker; an accepted worker keeps its client. Document why tracing and existing worker connection fields require a restart.
- 7e5bb5b: Record accepted CI fixes as neutral handoffs with links to the continuing run. Keep source runs out of failure statistics and Needs attention when a fix run continues the work. Task lists and board cards show the fix run's status. Unavailable fix loops, refused events, exhausted budgets, and CI timeouts still require attention.
  
  Preserve pending completion actions across CI fix runs and apply them with the final successful head’s actions.
- d740598: Forward parent steers to the single live child and record the receiving child in delivery receipts. Require a separate parent turn when a steer cannot be delivered, including after a restart. Withdraw unread guidance on interruption and keep the parent paused until new guidance or release. Show forwarding, parent delivery, and unread steers in the run transcript.
- 0abd5fa: Include the failed GitHub operation and up to 500 characters of decode detail in poll failure logs and Needs attention.
- f0f018d: Keep polling a repository when GitHub returns a server error for one item's snapshot: log a warning, commit the other items and the poll cursor, and fetch that item again in the next poll. A cycle budget reset now fetches only its item instead of polling the whole repository from scratch.
- 77ede43: Read harness credential environment variables and configuration files from descriptors, and manage SSH attempt homes per harness.
  
  Gateway credential slots and URL prefixes use `anthropic-messages` and `openai-responses`. Upgrade the gateway first, then the orchestrator, replacing `anthropic` and `openai` in `gateway.llm_providers`. For one release, the gateway accepts the previous URL prefixes as deprecated aliases so running attempts can finish. Preflight normalizes previous provider IDs and requires a gateway with credential reporting. Provisioner API-key names, Cloudflare provider records, and gateway credential environment-variable names stay the same.
- 973b47b: Serve the version endpoint before startup recovery so instances with long attempt histories pass upgrade health checks. Cache SSH checkout listings per connection, avoid connection records for finished attempts without checkouts, and log reconciliation progress at Info.
- 1d5414f: Route a pull request with merge conflicts and no checks to the configured CI fix loop. The fix task includes conflict resolution instructions and inherits pending completion actions. Unknown mergeability keeps the CI wait pending.
- fa220b4: Move configuration revision lists to History, with shareable entity filters and a compact history link on each entity page. Keep diffs and permitted reverts on History. Align configuration headings and edit controls, flatten metadata blocks, and improve form widths and phone controls.
- 4d60236: Record kernel task names and host PIDs for processes killed by attempt container memory limits. Show available process details and missing-detail counts below attempt outcomes, and report memory kills and repeated kills beside first-time-right statistics. Older records retain their kill counts with empty process lists.
  
  Serialize the repository check and build tasks to fit the worker memory limit, matching the existing test command. Document gate memory requirements and host kernel-log permissions.
- 9476883: Pass the rendered loop task unchanged to each child, with parent-written text as supplemental context. Record the exact child prompt in the transcript and display it in the run page's attempt details.
- 87aeb52: Log per-report session usage and pool rate-limit projection updates at Debug to reduce Info log volume.
- 69028ed: Explain that managed upgrades require completed GitHub App setup. Report a stopped service with its exit status or signal, and distinguish failed starts from readiness timeouts.
- 45bb9cb: Keep worker slots free while an idle upgrade defers new attempts. Show the requested version on deferred runs and worker rows, and report prolonged waits in Needs attention. Cancel a pending upgrade from Settings or with `DELETE /api/upgrade` to resume attempts without restarting.
- d950835: Add a public `/api/ready` endpoint that returns HTTP 503 during startup recovery and HTTP 200 afterwards. Managed upgrades require both the expected version and readiness before recording success, so a startup failure restores the previous package and both databases. Rollback supports releases that predate the readiness endpoint.
- d5fb58b: Replay blocked CI fix events after a cycle-budget reset without requiring a trigger label. Recheck the recorded PR head before admission and preserve failure diagnostics and completion actions across restarts. Keep paused fixes queued until their loop resumes.
- d0900a3: Restore pool reset notifications from persisted reports after restart. Refresh task details and history menus when any linked item changes.
- 4d5036a: Use the replacement child's report after an orchestrator restart instead of failing the attempt with the previous child's stored infrastructure failure. Preserve the previous failure in the transcript.
- 03d2f48: Add role binding support to the configuration form codec. Edit role bindings in the web UI with a member picker, scope selector, and role selector. Open a binding from Members or add one with the member preselected. Keep the text editor and revision history available for each binding.
- d0900a3: Refresh open run views during machine preparation and quota backoff for project readers. Machine creation takes the run’s ID and loop so its notices use the project scope. Keep idle boards cached when GitHub polls return unchanged items.
- acbf702: Compress ended attempts' SQLite transcripts in background segments while preserving transcript reads, pagination, and late messages. Report sealing failures with attempt diagnostics and skip malformed rows until restart. Require the transcript codec explicitly in SQLite compositions. Create compact runtime backups that omit freed database pages and sync them to disk before reporting success.
- 1948b10: Record the resolved billing pool on parent and child sessions and preserve parent billing across restarts. API-key sessions record their endpoint's provider name when available. Usage reads the recorded pool, with compatibility for older transcripts.
- 9cf0b5e: Share child continuation policy across Claude Code, Codex, Pi, and durable restart. Native resume reopens a conversation without sending input. Working children receive one continuation and unread guidance; supervised children wait. Persist a limit of three continuation turns per ten minutes and close interrupted tool calls with errors.
  
  Assign Claude session UUIDs before the first prompt and give operator messages stable UUIDs. Acknowledge guidance by native message IDs so identical messages have separate delivery receipts, and use Claude's pending-send count only for results without UUID receipts. Send the task to a retained Claude process that never acknowledged its prompt. A restored child keeps its unread messages until its call ends. Preserve unread Codex guidance across turn boundaries and active-turn reattachment. Failed resume returns interrupted without spending another child-session slot, and a replacement clears the previous child's infrastructure failure.
- de42ea4: Run standalone SQLite reads on a read-only worker connection so long queries permit transcript appends and HTTP responses to continue. Preserve main-connection transactions and reserved operations, and report p99 and maximum event-loop delay every minute while the server runs.
  
  Recover from read worker failures by routing later reads to the main connection, restarting the worker with bounded backoff, and reporting its state through `/api/health`.
  
  Read run summaries, their attempts, evidence, and board history aggregates in scoped read-only worker snapshots. Preserve consistent lifecycle states during concurrent completion and retries while transcript appends and HTTP responses continue. Roll back interrupted snapshots; use the main connection during worker recovery and within write transactions.
- e3cddea: Release completed API response bodies retained by SQLite's prepared-statement cache. Preserve SQL trace relationships while preventing cached lookup fibers from retaining request spans.
- 6e9df5c: Keep dismissed pool usage warnings hidden within the 80%, 90%, 95%, and 100% usage bands while displaying the current percentage. Warnings appear again when usage enters another band or the reset time changes.
- 8412ddc: Use Effect services for platform operations and deterministic service keys. Report worker JSON encoding failures as defects and preserve synchronous formatting and validation boundaries. Gateway composition supplies Crypto for auth-file names. Check all configured Effect diagnostics directly with the patched compiler.
- 702692b: Refresh older open pull request payloads once to record comparison bases. Omit attempts without new commits, show checks and review decisions only for whole-PR comparisons, and keep file names readable on phones.
  
  Use `scope` for the file-selection query parameter. Return specific 404 errors for unavailable comparisons and 409 errors for stale PR selections. Bound cached file responses to 512 KiB per entry and 64 MiB of serialized payloads, document the conservative 300-file comparison limit, and export file-change models separately from the GitHub service.
- d0900a3: Refresh open task details and history when newly linked items change task membership or cycle-budget asks change attention state.
- f7c670a: Format provider connection dates in local time, log local availability changes once at Info, and show an installation instruction when Codex is missing.
- e00e7f8: Keep the newest three managed upgrade backups after successful upgrades, with configurable retention and an external backup directory. Refuse upgrades when either the backup or instance filesystem has less free space than twice the database and WAL sizes, leaving the server and packages unchanged.
- 0e34ec1: Add `outcome_labels` to require a GitHub verdict before an agent completion succeeds, with a fresh labels-only read and a visible failure when the verdict is missing. Retry failed verification reads twice; if verification remains unavailable, require operator attention without rerunning the agent.
- 765be2e: Request Workflows write permission for write-access attempts so they can push changes under `.github/workflows/`. The GitHub App setup requests the permission, and installation checks report a missing grant. Existing App installations must accept the permission update. Read-access tokens continue to omit Workflows.
- d0900a3: Publish web change notices after committed writes. Idle connections send heartbeats without rebuilding overview, desk, or configuration projections. Filter live notices and bounded replay by project access.
  
  Refresh open statistics at UTC midnight as rolling windows advance.
- Updated dependencies [6a1cf79]
- Updated dependencies [d0900a3]
- Updated dependencies [e0cedc8]
- Updated dependencies [6e60662]
- Updated dependencies [7e39460]
- Updated dependencies [47c0f07]
- Updated dependencies [df0bd8f]
- Updated dependencies [b70b5fe]
- Updated dependencies [09417f7]
- Updated dependencies [b7ff637]
- Updated dependencies [5c3a684]
- Updated dependencies [10822d3]
- Updated dependencies [1674238]
- Updated dependencies [3e822f6]
- Updated dependencies [92f21ce]
- Updated dependencies [01467e3]
- Updated dependencies [153d3ea]
- Updated dependencies [25728fa]
- Updated dependencies [8c079aa]
- Updated dependencies [389f35e]
- Updated dependencies [a1c0d36]
- Updated dependencies [8d28709]
- Updated dependencies [e007d09]
- Updated dependencies [d0900a3]
- Updated dependencies [c396562]
- Updated dependencies [10154eb]
- Updated dependencies [dba9075]
- Updated dependencies [236290b]
- Updated dependencies [5d1254b]
- Updated dependencies [13bdef9]
- Updated dependencies [13bdef9]
- Updated dependencies [dbf14bb]
- Updated dependencies [9290433]
- Updated dependencies [12c3921]
- Updated dependencies [548e6b7]
- Updated dependencies [1c981c9]
- Updated dependencies [2482038]
- Updated dependencies [82b55aa]
- Updated dependencies [d0900a3]
- Updated dependencies [1f12974]
- Updated dependencies [9786f67]
- Updated dependencies [7e5bb5b]
- Updated dependencies [9d7dfb0]
- Updated dependencies [35f68ef]
- Updated dependencies [f632c1b]
- Updated dependencies [9132a5b]
- Updated dependencies [d740598]
- Updated dependencies [fc15261]
- Updated dependencies [3229601]
- Updated dependencies [0abd5fa]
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
- Updated dependencies [d0900a3]
- Updated dependencies [6e725ad]
- Updated dependencies [87aeb52]
- Updated dependencies [45bb9cb]
- Updated dependencies [b6a858e]
- Updated dependencies [d950835]
- Updated dependencies [0e34ec1]
- Updated dependencies [d5fb58b]
- Updated dependencies [294ebdd]
- Updated dependencies [10154eb]
- Updated dependencies [d0900a3]
- Updated dependencies [10154eb]
- Updated dependencies [10154eb]
- Updated dependencies [8cef39b]
- Updated dependencies [4d5036a]
- Updated dependencies [7c58461]
- Updated dependencies [03d2f48]
- Updated dependencies [d0900a3]
- Updated dependencies [acbf702]
- Updated dependencies [1948b10]
- Updated dependencies [9cf0b5e]
- Updated dependencies [9e30c8c]
- Updated dependencies [de42ea4]
- Updated dependencies [e3cddea]
- Updated dependencies [6e9df5c]
- Updated dependencies [ef5aa4d]
- Updated dependencies [69ba086]
- Updated dependencies [8412ddc]
- Updated dependencies [702692b]
- Updated dependencies [d0900a3]
- Updated dependencies [81330c9]
- Updated dependencies [fbd379a]
- Updated dependencies [fc18d3f]
- Updated dependencies [0e34ec1]
- Updated dependencies [50ab3dd]
- Updated dependencies [765be2e]
- Updated dependencies [d0900a3]
  - @usine/core@0.7.0
  - @usine/config@0.6.0
  - @usine/orchestrator@0.6.0
  - @usine/github@0.5.0
  - @usine/engine@0.7.0
  - @usine/expression@0.6.0
  - @usine/agents@0.7.0
  - @usine/durable@0.3.0
  - @usine/gateway@0.3.0

## 0.5.0

### Minor Changes

- d1fd769: Run Boat workers with gateway-held Claude and ChatGPT subscriptions over Tailscale. Add saved snapshot validation, per-sandbox ephemeral auth keys, gateway name resolution, and tailnet cleanup. Configure a prepared snapshot and Tailscale OAuth environment variables to use a Boat gateway without LLM API keys.
- 21813b5: Add configuration editing, creation, deletion, revision history, export-format diffs, and reverts to the web UI. Preserve drafts on validation errors and revision conflicts. Include declared labels in the configuration view and remove the obsolete configuration reload endpoint.
- 8cb790a: Show cloud quota refusals in Needs attention with recovery steps and explain affected runs on board cards and run pages. Retain quota warnings through retries and clear them after machine creation succeeds.
- fdecd7e: Add configuration forms for agents, workers, settings, and repositories with lanes. Forms validate with the entity schemas, display field errors, preserve drafts when switching to text, and save revisions with optional messages. Add installation repository and live label choices, keyboard and drag lane ordering, persona previews, and worker restart and container-limit guidance.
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
- 24dc884: Add project boards and task navigation across several repositories, with repository filters and redirects from repository-based URLs. Add project forms for names, repository order, and shared lanes. Loop creation selects a project and limits selector choices to that project's repositories.
- 7bf348a: Add projects with ordered repository membership, shared lanes, and project-owned loops. Scope trigger execution to each project and expose projects through configuration and operator APIs.
  
  Migrate existing configuration and runtime loop references together, preserving runs, pauses, suppression, cycle budgets, and attention acknowledgements. Export version 2 project folders, accept legacy imports, and keep unique short loop names and single-repository editors working.
- 794dd6e: Publish the operator HTTP API as an OpenAPI 3.1 document at the public `/api/openapi.json` endpoint. Add route descriptions, authentication requirements, and a generated HTTP reference to the documentation site.
- d903ac6: Add Dismiss and Undo to Needs attention. Dismissals persist with the operator and time, exclude matching entries from attention counts and badges, and show under Dismissed on the overview. Changed entries appear again. Dismissing preserves run actions and cycle budgets.
- 7010543: Add a command palette with project, task, run, and configuration navigation and available page actions. Show running counts in the sidebar and last refresh times with persistent failure warnings in page headings.
- 4f37e20: Add npm channel checks and browser upgrades for global server installations managed by systemd. Automatic upgrades wait for running attempts to finish; a separate helper restores the previous package version if the new operator API fails to start. Configure the channel and mode with `usine config edit settings instance` and install the helper service from the server guide.
- e59f7b8: Support endpoint webhook delivery with HMAC-SHA256 verification and startup configuration of the GitHub App hook URL. Refresh registered repositories through existing hints, show the running mode and last hint in Settings, and warn after ten minutes without a verified delivery. Endpoint mode requires an active App webhook and `USINE_GITHUB_WEBHOOK_SECRET` in the instance environment.
- 5e4644e: Add webhook deliveries mode to refresh managed repositories about every 10 seconds using GitHub App delivery summaries. Persist the delivery cursor across restarts, preserve the normal polling cadence, and show the last received hint in Settings.

### Patch Changes

- fd4123b: Fix Boat gateway preflight by using Node's HTTP client for SSH workers. Gateway probes now preserve the `Host` header when connecting to a tailnet address.
- 0536c26: Exclude unchanged configuration entities from import revisions when adding or removing a worker. Preserve worker preference changes and canonical values across configuration export and import.
- 973be48: Hide the resume action for Codex children that used an external credential, including the gateway's ChatGPT login. Sessions that used a local login keep their resume command and recorded Codex home.
- f7b42bb: Highlight the selected command palette item. Previously, hovering an item or moving the selection with the arrow keys changed nothing on screen.
- 40a70c2: Record configuration revision positions only for workers, relative to the worker list. Adding or removing an entity no longer adds unrelated entities to the revision or their `usine config log` history. Preserve worker order when importing and replaying revisions.
- 52d1734: Include the same diagnostic message in board move rejection logs and HTTP responses for missing projects, items, or lanes and read-only lanes.
- 68b5681: Fix durable backup filenames for destinations with dots. Preserve only `.sqlite` and `.db` extensions; append `.durable.sqlite` to all other destination names.
- 129d669: Start with healthy workers when another worker fails preflight. Exclude failed workers from scheduling, show their messages in Needs attention, and retry with backoff until they recover. Worker preflight includes address and credential initialization. Startup still fails if every worker fails, and live reload still refuses revisions whose preflight fails.
- e3202dc: Print startup sign-in links only on terminals. Check local admin token ownership and reject symbolic links, and fail lifecycle commands when the token file is unreadable or unsafe. Record token use at most once a minute, delete expired credentials when listing tokens, and revoke GitHub user tokens after reading identity.
- 93bbe77: Upgrade the Pi packages to 1.4.0 and define the checkpoint policies required by pi-durable. Attempt and hold documents retain their existing delta-storage behavior. Disable the task restart limit to preserve automatic resumption after repeated crashes.
  
  Back up the instance with `usine backup <path>` before upgrading. Starting the upgraded server migrates `durable.sqlite` to SQLite storage schema version 2, which pi-durable 1.3.0 and earlier cannot open. Do not downgrade usine past this release: `usine upgrade <older version>` cannot reverse the storage migration.
- e13fcb6: Prune attention acknowledgements when overview entries disappear or change revision. Preserve current dismissals and Undo while removing obsolete records for repeated schedule failures and changing worker attempt counts.
- faa6750: Show needs attention in a header notification tray with grouped rows, live counts, and run actions. On phones, the tray opens as a full-width sheet. Overview keeps the full list and dismissed entries.
  
  Cycle-budget rows show the exhausted loop and provide keyboard-accessible details with completed rounds and each loop's run count.
  
  Unconfigured-worker rows provide keyboard- and touch-accessible details with attempt counts and recovery instructions.
- 56d4c04: Wait for all usine dependencies to resolve on npm before offering or starting a server upgrade. Retry registry propagation errors during installation, and record the rollback failure stage so automatic mode can retry install failures while continuing to skip health-check failures.
- 9af38cb: Install Pi's HTTP dispatcher before opening the first parent harness. Server requests use proxy-aware HTTP/1.1 connections with five-minute stream timeouts, and interrupted response streams reject without an unhandled dispatcher error terminating the process.
- f54b3bd: Show Needs attention warnings when a pool's latest reported rate window reaches 80% and has a future reset. Include the recorded login, percentage, and reset time, with Dismiss and Undo. Clear warnings when a newer report recovers or the window resets, independently of scheduling.
  
  Expose the latest stored snapshot per pool through `RunReader.latestPoolRateLimits()`, with a partial index on the existing transcript table.
- 0f4d653: Report an HTTP 403 on the executor's salvage push as a `GitHubPushFailure` with the repository, refused ref, GitHub's stderr message, and the single-repository installation token scope. The run page and Needs attention show the failure while the checkout remains available for salvage recovery. The failure does not retry the attempt automatically, and a later successful salvage preserves its failure history.
  
  `SalvageRetained.pushFailure` records the typed failure. Older salvage records decode this field as `None`. Canceled attempts remain canceled, and questions and blockers retain item suppression.
- 8cd2d1c: Restart the previous server after a failed upgrade or rollback install when that version remains installed. Preserve the original upgrade failure reason after recovery, and request a manual reinstall only when the installed version matches neither the target nor the previous version.
- 52d1734: Keep the last verified upgrade version available while a newer release is still publishing. Report registry probe details in logs and reserve the upgrade status message for upgrade failures.
- f648872: Prefetch web screen data during navigation and share query options across pages, drawers, and actions. Keep statistics visible during window changes and preserve transcript history when opening a run from its drawer.
- 52c76fa: Show workers with three consecutive unanswered probes in Needs attention, with the last answer time and links to affected runs. Keep worker status visible beyond recent transcript pages, clear recovered workers even after an orchestrator restart, and recheck memory on slot reductions during reload.
  
  Distinguish a worker's first confirmed answer from outage recovery in the transcript and its checkpoints.
- de8dcb8: Preserve conversation following when scroll input leaves the viewport still, including gestures at a tool output's edge, horizontal code scrolling, and scroll keys in a focused tool output.
- 460d50b: Retry temporary model provider capacity refusals automatically, with a delay and the existing three-attempt cap. Retries resume from salvaged work; the run page shows the provider message and the next attempt time. The retry deadline survives orchestrator restarts and cancellation stops the wait.
  
  Add typed capacity failures, child reports, and provider retry starts. Codex and Claude use structured overload codes where available, while message-only errors recognize capacity refusals, HTTP 529, and HTTP 503 with a retry hint. Other task failures retain their existing behavior.
- f24b4a3: Preserve attention dismissals during startup until polling and schedule triggers each report a cycle. Overview refreshes then resume pruning obsolete dismissals.
- 34eae4d: Calculate worker utilization from slot counts in configuration revisions. Clarify that every second successful run of a loop on one item, including a rebase loop, counts against first time right.
- 2bf4be2: Add the usine logo to the sidebar and the browser tab, and show running runs, attempts, and tool calls with an animated logo instead of a pulsing dot or a spinner.
- 8e49188: Show exe.dev attempts' GitHub label changes, comments, and reviews in the run reader. Match each attempt against its worker's bot identity and preserve operator board moves under the instance App.
  
  Recompute cached attribution when the configured worker identities change, including workers used by overlapping attempts.
  
  `GitHubItemHistory.appChanges` now requires the writer's `BotLogin` as its fourth argument, and `Operator.githubChanges` takes the current instance before the run ID. Removed workers have unknown writers, so the reader logs and omits their agent changes. exe.dev VMs share an integration bot; another VM's writes in the same attempt window can be attributed to the attempt.
- Updated dependencies [fd4123b]
- Updated dependencies [d1fd769]
- Updated dependencies [21813b5]
- Updated dependencies [0536c26]
- Updated dependencies [8cb790a]
- Updated dependencies [fdecd7e]
- Updated dependencies [88eac4f]
- Updated dependencies [9e14070]
- Updated dependencies [9e14070]
- Updated dependencies [40a70c2]
- Updated dependencies [e59f7b8]
- Updated dependencies [52d1734]
- Updated dependencies [6541e90]
- Updated dependencies [4739c13]
- Updated dependencies [3fa96e0]
- Updated dependencies [dd88a31]
- Updated dependencies [4144c5f]
- Updated dependencies [d64b7c3]
- Updated dependencies [129d669]
- Updated dependencies [79174da]
- Updated dependencies [1c1e516]
- Updated dependencies [59d6496]
- Updated dependencies [e3202dc]
- Updated dependencies [6d7f66f]
- Updated dependencies [78b1a94]
- Updated dependencies [9ea42f2]
- Updated dependencies [a22dc8e]
- Updated dependencies [93bbe77]
- Updated dependencies [79174da]
- Updated dependencies [24dc884]
- Updated dependencies [7bf348a]
- Updated dependencies [a22dc8e]
- Updated dependencies [e13fcb6]
- Updated dependencies [794dd6e]
- Updated dependencies [d903ac6]
- Updated dependencies [56d4c04]
- Updated dependencies [9af38cb]
- Updated dependencies [f54b3bd]
- Updated dependencies [f54b3bd]
- Updated dependencies [0f4d653]
- Updated dependencies [4f37e20]
- Updated dependencies [56e79a7]
- Updated dependencies [e59f7b8]
- Updated dependencies [52c76fa]
- Updated dependencies [dfc713d]
- Updated dependencies [460d50b]
- Updated dependencies [f24b4a3]
- Updated dependencies [34eae4d]
- Updated dependencies [1c1e516]
- Updated dependencies [4f37e20]
- Updated dependencies [e57d084]
- Updated dependencies [5e4644e]
- Updated dependencies [8e49188]
  - @usine/orchestrator@0.5.0
  - @usine/core@0.6.0
  - @usine/config@0.5.0
  - @usine/github@0.4.0
  - @usine/engine@0.6.0
  - @usine/expression@0.5.0
  - @usine/durable@0.2.1

## 0.4.0

### Minor Changes

- e84a999: Every `usine` command reads `.env` in the instance folder when it starts, so `usine restart` and `usine upgrade` work from a shell that doesn't set a gateway's admin token or the other variables that `usine up` reads. As with dotenv, a variable that the environment sets keeps its value, and `.env` sets the others. usine doesn't expand variables or run commands in `.env`, and doesn't pass its variables to child processes beyond their allowlists. A `.env` that exists but can't be read stops the command with status 1.
- e22d67c: The CLI manages a running instance. `usine up` writes `.usine/instance.json` with its PID, port, version, start time, and command line, next to `.usine/instance.pid`, and removes both when it exits.
  
  - `usine status` reports whether `usine up` runs, its PID, address, engine version, uptime, open runs, and a newer pinned version on npm. It exits with status 3 if none runs.
  - `usine stop [--timeout <seconds>] [--force]` sends `SIGTERM` and waits for the drain. A repeated `stop` doesn't end the drain; `--force` does.
  - `usine restart` stops the instance and starts its recorded command line in the background, with the output in `.usine/usine.log`. `usine up --detach` does the same start for a stopped instance.
  - `usine upgrade [<version>] [--check]` backs up the stores into `.usine/backups/`, moves the `@usine/*` pins in `package.json`, installs them with the instance's package manager, commits the change, and restarts. For an engine outside the instance, such as a checkout, it changes nothing and says how to update it.
  
  `restart` and `upgrade` refuse while a run has a running attempt, unless `--force`, and when neither the shell nor the instance folder's `.env` sets a gateway's admin token variable.
- 4c63872: `usine up` takes `--log-level <level>`, or `USINE_LOG_LEVEL`, with `trace`, `debug`, `info`, `warn`, or `error`, in any case. The default stays `info`. Use `debug` to see the lines that say why usine skipped or deferred something, such as a run left out of **Needs attention** or a pull request that a poll didn't fetch again. An unknown level stops `usine up` with the usage. `usine up --detach`, `usine restart`, and `usine upgrade` start the new process with the level of the recorded launch.
- 77bf7eb: `usine up --origin <url>`, or `USINE_ORIGIN`, names the URL at which a proxy publishes the UI, such as the HTTPS URL of `tailscale serve` ([#609](https://github.com/basaltbytes/usine/issues/609)). The operator API accepts browser requests from pages at that origin, as it does from the loopback names, and refuses other origins. The server still listens only on `127.0.0.1`. `usine up` records the origin in `.usine/instance.json`, so `usine restart` passes it again, and `usine status` shows it.
- 7d338a2: `usine up` can export its spans over OTLP/HTTP. Add a `tracing` block with `otlp_url`, the collector's traces endpoint without credentials or a query string, and an optional `service_name` to `usine.yaml`. Without the block, no spans are exported. A reload refuses a changed `tracing` block with `RestartRequiredError`.
- 77bf7eb: `usine status`, `usine stop`, `usine restart`, and `usine upgrade` manage an orchestrator that a systemd service runs with `systemctl` ([#609](https://github.com/basaltbytes/usine/issues/609)). `usine up` records the system service whose cgroup it runs in, from `/proc/self/cgroup`, as `systemdUnit` in `.usine/instance.json`. If `systemctl show` reports the process as that service's main process, the commands start the drain with `systemctl stop --no-block`, so that systemd doesn't restart the service, and start it again with `systemctl start`, waiting until the new process answers. A start whose service fails or waits to restart is stopped with `systemctl stop --no-block`, so that a failing start, such as a failed migration, doesn't repeat, also when `systemctl start` itself fails. `usine status` adds a `service` line. A failed `systemctl` command, such as one that the user may not run, stops the command with status 1 and names it.

### Patch Changes

- 1f7b315: Change the license from MIT to AGPL-3.0-only. Versions published before this one stay under MIT.
- 32535dd: Each board lane scrolls its own cards, so scrolling one lane no longer moves the others. The lanes fill the board's height, and a lane fades its top or bottom edge while cards are hidden there.
- ceba675: Show the saved harness and model used by Retry and flag agent definition changes in run details. Edit and retry uses the current loaded definition, including when the task and agent name stay the same. Reject cancellation of failed and succeeded runs with a clear error while preserving repeated cancellation of canceled runs.
- 392e165: Needs attention no longer lists entries about an issue that is closed or a pull request that is closed or merged. Each poll closes the item's cycle-budget ask with the reason `ItemClosed` and records it in the new `usine_cycle_ask_closures` table. The closure isn't a reset: the item keeps its generation and reservations, so a reopened item at its limit asks again. A failed run on such an item keeps `canResolveFailure` but isn't listed, and its drawer says `Issue closed`, `Pull request closed`, or `Pull request merged`.
  
  Adds `CycleBudgets.close` and `CycleBudgetAskCloseReason` to `@usine/engine/cycle-budget`, `ItemProjectionReader.get` to `@usine/engine/item-projection`, `RunDetailView.settledItemState` to `@usine/orchestrator/operator`, and `SettledItemState` to `@usine/config/board`.
- 80f2eb6: The run page's **Resume this session** command finds a Codex child's session in the attempt's own Codex home, which an attempt behind a gateway with `openai` in `llm_providers` gets: it sets `CODEX_HOME` to that directory before `codex resume`. For a child whose model requests used the gateway's credential, the line under the command says that the gateway credential isn't available from your shell, instead of naming the attempt's harness login. On a provisioned worker, such a child gets that line under the note about the attempt's machine, as the gateway credential or API key.
- 3d54b01: Codex sessions now have a price. `SessionTokensUpdated` has an optional `breakdown` of input, cached input, cache write, and output tokens, which Codex children report. `@usine/agents/openai-prices` exports `openAiPrice`, which prices a breakdown at OpenAI's API rates for the models that the supported Codex CLI versions list.
  
  Run and task usage prices a Codex session that its harness didn't price from that table, marked as an estimate in the ChatGPT plan and not in the API keys pool. ChatGPT plan sessions that Pi prices keep Pi's figure, now shown as an estimate. A Codex model without rates stays unpriced and is logged once. The run page shows ChatGPT plan prices instead of `No dollar rate`.
- 9be864d: Two instance folders that share a GitHub App and an SSH worker machine no longer remove each other's attempt containers at startup.
  
  - `usine up` reads the instance ID from `.usine/instance-id`, and writes a new UUID there at its first start. A file that doesn't contain a UUID stops `usine up` with status 1 instead of being replaced, because with a new ID usine no longer removes the containers it left before.
  - Each attempt container gets the label `dev.usine.instance-id=<instance ID>` beside `dev.usine.instance=github-app-<App ID>`, and a process removes only the containers that have both its labels. A container that an earlier version left after a crash has no ID label, so no process removes it; remove such containers once with `docker rm`.
  - `@usine/core/instance` adds `InstanceId`. `SshExecutorOptions` requires `instanceId`, and `runtimeLayer` and `workerEngineLayer` in `@usine/orchestrator` take it after the instance directory.
- b2df567: An SSH worker's attempt containers get CPU, memory, and process limits derived from the machine for each limit that `workers[].container` leaves out of `usine.yaml`. Preflight reads the machine's CPUs (`nproc`), `MemTotal`, and the lower of `kernel.threads-max` and `kernel.pid_max`, subtracts a reserve for the machine's own processes (0.5 CPU, 1024 MiB, 1024 tasks), and divides by `max_concurrent_attempts`. A machine with 4 CPUs and 8 GiB gives each container 3.5 CPUs and 7168 MiB with one slot, and 1.16 CPUs and 2389 MiB with three. A value in `usine.yaml` still wins. A provisioned worker derives the limits for one attempt on its first machine each day, and its machines keep them until the next day's first machine.
  
  - `SSH Worker runs each Attempt in its own container` logs the limits each time the executor records them, including for a container started before any preflight on the worker, and `SSH Worker preflight verified` logs them at preflight, with `derivedLimits`, `slots`, `machineCpus`, `machineMemoryMib`, and `machineTasks`. The **Workers** page shows the limits that the last preflight applied and which ones it derived.
  - `WorkerContainer.cpus`, `memoryMib`, and `pids` in `@usine/config`, and the same fields of `SshWorkerAddress.container` in `@usine/executor/ssh`, are `Option`s; `None` derives the limit.
  - `PreflightReport` has `containerLimits`, and `MachineGrant.checked` is a `MachineCheck` with the checked brains and the limits. `@usine/core/worker` exports `ContainerLimits` and `CONTAINER_LIMITS`, the names of its fields.
  - `WorkerPreflight` keeps the last limits that a machine check applied, and `WorkerConfigurationView.containerLimits` returns them. `ContainerView` returns null for a limit that `usine.yaml` leaves out.
- ce89267: `usine up --detach`, `usine restart`, and `usine upgrade` wait for a long startup recovery instead of reporting that the new process didn't answer. The orchestrator listens only after startup recovery reconciles the checkouts that earlier attempts left on workers, which can take minutes. A start now keeps waiting while the new process writes to `.usine/usine.log`, and gives up after `--timeout` seconds (120 by default) in which the process neither listens nor writes a line. The process keeps running when the command gives up.
- 9c7ea97: Runs on `effect` 4.0.6 instead of 4.0.0-rc.111 ([#494](https://github.com/basaltbytes/usine/issues/494)). When `usine up` can't open `.usine/runtime.sqlite`, it stops with `runtime store error: could not open local database` and the reason, instead of a defect with SQLite's error.
- 9077f43: `usine stop --force`, `usine restart --force`, and `usine upgrade --force` send `SIGKILL` to an orchestrator that still runs after `--timeout` ([#573](https://github.com/basaltbytes/usine/issues/573)), and print `usine (pid <pid>) did not exit within <timeout>. Sent SIGKILL: the next start reattaches the running attempts.` Before, the command exited with status 1 and suggested `--force`, which was already set. `restart` and `upgrade` then continue with the start. If the process still runs 5 seconds after `SIGKILL`, the command fails with `KillTimeoutError`.
- b689685: Board items now include their GitHub state (`BoardItemLink.state`), so every view that lists an item can show whether it is open, closed, or merged.
  
  The web UI shows each issue and pull request the same way on every page: its GitHub icon and number in GitHub's state colour, linked to GitHub. A task is named after its earliest issue, or its pull request if it has no issue, with that item's number inline in the title. The run page, the run drawer, and the task page share one header. Run actions depend on the run's state: for a question from the agent, **Mark answered** is the primary action, and actions that apply less often are under **More actions**.
- c6efd59: `usine status`, `usine stop`, `usine restart`, and `usine upgrade` read the `.usine/instance.json` of a `usine up` that started before `--log-level` existed. They ignored that record as unreadable, so `usine restart` refused the instance. `usine restart` now starts it again at the `info` log level.
  
  `usine restart` also restarts an instance whose record is missing or still unreadable, such as one that `@usine/server` 0.3.0 started, which writes only `.usine/instance.pid`. It checks for running attempts and gateway variables on the port where that process answers, stops it, and starts `usine up` as `usine up --detach` without flags would, on the port that the shell or `.env` sets. Before, it refused and said to run `usine stop`, then `usine up --detach`.
- 77bf7eb: The macOS sleep warning of `usine up` also suggests running the orchestrator on an always-on server, and links to the new guide [Run the orchestrator on a server](https://docs.usine.dev/guides/run-the-orchestrator-on-a-server/) ([#609](https://github.com/basaltbytes/usine/issues/609)). The guide creates a Hetzner Cloud server in the gateway's private network with `infra/hetzner/gateway/gateway.sh orchestrator`, runs `usine up` in a systemd service, publishes the web UI on the tailnet with `tailscale serve`, and moves an instance there from a laptop.
- cd25ce0: The operator API adds `GET /api/statistics?window=7d|30d|all` (30 days by default), which computes from the stored runs, their usage, and the stored items how the factory ran in the window: closed runs by outcome, loop, agent, and harness, model, and effort; run and attempt time with median and 90th percentile beside the mean; tokens per pool and the cost of priced runs; runs closed per day; first-pass merges and lead time to merge; queue wait, attempts per run, and slot use per worker; and Needs attention entries with their waits. `RunReader.closedSince` reads the runs closed since a time.
  
  The overview ends with a Statistics section that shows these as figures and charts, with a switch between 7 days, 30 days, and all runs.
- b6f6afe: `GET /api/statistics` now returns the tasks done in the window, a task being done when its pull request merges: each task's time from its first run to the merge with the median, the split of task time between the loops' attempts and waiting, each loop's median run time, the share of tasks with no second round, the operator actions per task, and the tokens per task by loop, with a cost only when every session has a price. The run statistics move to `GET /api/statistics/runs`, which reports medians only.
  
  The Statistics section now leads the overview with four blocks: Tasks done, Time per task, First time right, and Tokens per task. The run statistics sit behind a collapsed Details disclosure and load when it opens.
- 266986a: The nine `@earendil-works/*` packages are at 1.2.0. pi-durable 1.2 closes the harness on any storage error, a read included, so `DurableHarness` now handles a failed harness instead of a poisoned session or a stuck step:
  
  - An attempt that is running when a storage error fails the harness fails with a retryable `InfraFailure` whose cause is the new `DurableStorageFailed`, and the engine retries it from salvage. The harness reopens the storage, aborts those attempts' tasks, and resumes the other tasks.
  - A storage error before the harness resumes its tasks fails the layer with a `DurableHarnessError` that names the error, and `usine up` doesn't start.
  - If the reopen fails, or the reopened harness fails within a minute, the harness stops until the orchestrator restarts.
  
  `HarnessListener` replaces `onReopen` and `onStop` with `onFailure`, `BeforeResume` also receives the storage, and `StuckStepReports` is removed. The `subagent` tool returns the child's report as `output`, the field that pi-durable 1.2 reads instead of `content`.
- 6388474: Record the time and configured operator of each failure resolution. Include resolutions in the failure-to-answer median, with separate retry and resolution figures, and refresh cached statistics after resolution. Preserve the first resolution across repeated requests and later retries.
- 5bc5cf5: The Board places a running card by its Item's current labels first. While a Task's newest open Run is `Running` and its current Item is open, the card goes to the first label lane that matches the Item's current labels, so a card moves to In progress as soon as `start-dev` swaps `ready-for-agent` for `agent-in-progress`. The card stays in the lane its Run's trigger matched, read from the Run's Event, only if the current labels match no label lane, for example after a Loop removes its trigger label and sets no other. The Task page names the same lane, and a Board move records the lane the card showed in.
- fdbad56: The salvage commit leaves out the `.pnpm-store`, `node_modules`, and `.turbo` directories at any depth, even if the agent staged them, as well as what Git ignores. It also leaves out each file larger than GitHub's 100 MiB limit. Before, `git add --all` staged pnpm's store when pnpm created it in the checkout, which it does when its default store is on another filesystem, as in an SSH worker's container. GitHub then refused the push for its files over 100 MB, so the salvage kept the checkout and pushed nothing (#581). A checkout whose only changes are in those directories now has nothing to salvage. A salvage that leaves out a file over the size limit pushes the rest and records `PartlyPushed`, with a message that names the files and their sizes, so the worktree that has their only copy stays on the worker.
  
  `@usine/core/attempt/salvage` adds `SalvagePartlyPushed` to `AttemptSalvage`, with the salvage `ref`, the pushed `commit`, the worktree's `path`, and a `message` that names the files left out. The engine resumes the run's next attempt from its `ref` and `commit`, as it does from a `Pushed` salvage. The executors keep its worktree, provisioned machine, or Cloudflare sandbox, as they do for a `Retained` one. The run drawer shows the pushed ref and commit, the worktree's path, and the files left out.
- fdbad56: A salvage push that GitHub refuses for a file over its size limit (`GH001`) is now recorded as `Rejected`, and startup recovery doesn't push the same commit again. Before, the salvage recorded it as `Retained`, and every startup pushed the checkout again before the HTTP server listened, about a minute each time, and GitHub refused it each time (#581).
  
  `@usine/core/attempt/salvage` adds `SalvageRejected` to `AttemptSalvage`, with the worktree's `path`, the refused `commit`, and the remote's `message`. `AttemptRecovery` requires `rejected`, the attempt's recorded `SalvageRejected` or `None`, and the engine's salvage candidates fill it from the stored salvage. The executors keep the worktree, the provisioned machine, or the Cloudflare sandbox of a `Rejected` salvage as they do for a `Retained` one. Recovery records the same `Rejected` salvage while the checkout's head is the refused commit, and salvages and pushes again once the checkout changes. A recovery that can't inspect the checkout, or can't commit its changes on top of the refused commit, also records the same `Rejected` salvage instead of `Retained`, so that a later startup doesn't push the refused commit again. The run drawer shows the rejected work's path and GitHub's message.
- ae53a5a: The web UI's sidebar shows each project after a repository mark: the owner's GitHub avatar, or the repository name's first letter if the avatar doesn't load. Overview, Board, Tasks, and each configuration page have an icon, and the icons and marks line up in one column. The project breadcrumb, the board heading, the Repositories list, a repository's page, and a loop's Repositories fact show the same mark.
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
- 2f78d3a: On macOS, `usine up` reads `pmset -g` at startup and logs a warning if system sleep is on and `caffeinate` doesn't prevent it ([#603](https://github.com/basaltbytes/usine/issues/603)). A sleep drops the orchestrator's SSH connections to workers and the gateway. Run `caffeinate -s` while runs are open, or turn off sleep on AC power with `sudo pmset -c sleep 0`. The check doesn't stop startup.
- 6751a49: The web UI's tables give one column the remaining width and keep the other columns at their content's width. On the Workers list, a worker's slot cells stay on one line. In a worker's preflight table, each check's description wraps at 224px and **Detail** takes the rest of the table; in a narrower table, the time folds under the result and the message under the check. The Workers and Repositories lists fit beside the sidebar and on a phone without scrolling sideways, and a provisioned worker's Machines table wraps what each machine is for instead of scrolling sideways beside the facts rail.
- a55ab58: Each run is now a trace of its own: its root span, `RunDriver.drive`, links to the span that launched the run, such as a poll cycle or an approval request. The **Settings** configuration page shows the `tracing` block, and a reload refused for a changed `tracing` block links to it. A malformed `OTEL_RESOURCE_ATTRIBUTES` now stops `usine up` with a message that names the key, instead of crashing it. The web UI no longer sends trace headers.
- e5d9dcb: Fixes two cases where usine acted as if an attempt's parent task had stopped when it couldn't confirm the stop. The executor salvaged and removed the attempt's worktree under a parent task that could still run, and the run's retry, or the next run of the loop on the item, could start on another slot or worker beside it.
  
  While a stop is unconfirmed, the executor now keeps the worktree without salvage, and the next confirmed stop salvages and removes it. No run of the loop starts an attempt on the item until a reconcile confirms the stop. The run page and the item's stalled entry on **Overview** show **Waiting for attempt \<n\> to stop on \<worker\>**, and the **Needs attention** entry says that no new attempt starts on the item.
  
  `StepExecutor.interrupt` and `Executor.cancel` take a `StopReason` (`cancel`, `failed`, or `startup`, from `@usine/core/attempt`), which the executor logs. `UnconfirmedStop` records the run's loop and item and the reason, `RunDetailView.unconfirmedStop` names the attempt that an open run waits for, and the desk's stall reasons gain `WaitingForStopView`.
- a5ed825: Fixes a canceled attempt that gave up its worker slot when usine couldn't confirm that its parent task stopped, so another attempt could start on that worker beside the task. The attempt now keeps its run's slot, also after its execution acquired the checkout and without a restart. Each reconcile retries the stop and frees the slot once the stop succeeds. After a restart, startup still occupies a slot for each closed attempt whose stop it can't confirm.
  
  `RunEngine.cancel` moves the slot of the run's fiber to the attempt before it stops the parent task. `UnconfirmedStops` in `@usine/engine/engine` lists the attempts whose stop the engine retries, and `UnconfirmedStops.empty` lists none; `OperatorObservation` requires it. **Needs attention** shows each attempt as an `UnconfirmedStopNeed`, **\<loop\>: parent task not stopped**.
- 2f78d3a: Log lines start with an ISO 8601 timestamp in UTC, such as `[2026-10-27T02:25:13.123Z]`, instead of the local time of day ([#603](https://github.com/basaltbytes/usine/issues/603)). The local time had no date or offset and depended on the time zone that the process resolved, so after the change from summer time on 2026-10-25, a long-running orchestrator's log read one hour ahead of the machine's clock. Span events still go to the tracer.
- Updated dependencies [1f7b315]
- Updated dependencies [8ea9f5b]
- Updated dependencies [d819599]
- Updated dependencies [1514af9]
- Updated dependencies [ceba675]
- Updated dependencies [392e165]
- Updated dependencies [b3e696a]
- Updated dependencies [80f2eb6]
- Updated dependencies [80f2eb6]
- Updated dependencies [4942c44]
- Updated dependencies [80f2eb6]
- Updated dependencies [3d54b01]
- Updated dependencies [9be864d]
- Updated dependencies [b2df567]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [4c63872]
- Updated dependencies [bf21f9c]
- Updated dependencies [b689685]
- Updated dependencies [4c63872]
- Updated dependencies [dfd0936]
- Updated dependencies [cd25ce0]
- Updated dependencies [b6f6afe]
- Updated dependencies [962517f]
- Updated dependencies [266986a]
- Updated dependencies [ac701f0]
- Updated dependencies [4c63872]
- Updated dependencies [9077f43]
- Updated dependencies [6388474]
- Updated dependencies [4c63872]
- Updated dependencies [5bc5cf5]
- Updated dependencies [afbac5c]
- Updated dependencies [f01e5f2]
- Updated dependencies [fdbad56]
- Updated dependencies [fdbad56]
- Updated dependencies [4c63872]
- Updated dependencies [770b9a4]
- Updated dependencies [7d338a2]
- Updated dependencies [2183c07]
- Updated dependencies [9782e74]
- Updated dependencies [40be06c]
- Updated dependencies [905bbc4]
- Updated dependencies [a55ab58]
- Updated dependencies [e5d9dcb]
- Updated dependencies [a5ed825]
- Updated dependencies [4c63872]
  - @usine/config@0.4.0
  - @usine/core@0.5.0
  - @usine/durable@0.2.0
  - @usine/engine@0.5.0
  - @usine/expression@0.4.0
  - @usine/github@0.3.0
  - @usine/orchestrator@0.4.0

## 0.3.0

### Minor Changes

- 794a1cf: `usine backup <path>` also copies the durable storage, `.usine/durable.sqlite`, to `<name>.durable<ext>` next to the runtime database copy. Restore both files together; an attempt that was running at backup time then reattaches to its parent task.
  
  `@usine/durable/backup` exports `backup` and `DurableStorageBackupError`, and `@usine/durable/live` no longer exports `durableStoragePath`.
- 56ce81e: Adds `GET /api/configuration`, which returns the parsed instance folder with its runtime state: loops, agents, workers, gateway settings (the admin token's variable name only), repositories, settings, and quarantined loops and invalid agents with their errors. It also responds in setup mode.
  
  `@usine/orchestrator/operator` exports `OperatorConfiguration` and `ConfigurationView`, and `stepExecutorLayer` provides `WorkerStatus` from `@usine/orchestrator/worker-status`. The web UI adds a Configuration section with read-only pages for loops, agents, workers, repositories, and settings, each with a **Reload configuration** button.
- 42720dd: Operators can mark a failed run's latest failure resolved, clearing its attention flags but keeping its outcome, transcript, and retry controls. Later failures flag it again; stale requests are rejected.
- 466e711: When an attempt ends without success, the executor commits uncommitted changes, pushes HEAD to `usine/salvage/<run>/<attempt>`, shows the ref in the run drawer, and checks it out for the next retry.
  
  `max_attempt_minutes` and `max_attempt_tokens` have no default: an absent setting leaves that half of the runaway guard off, and an armed limit steers the parent once at 80% before tripping. Consumed tokens count output plus uncached input for Codex, Claude, and Pi. The attempt channel protocol is version 7, and stored protocol-v6 transcripts stay readable.
  
  Startup reconciles retained and crashed attempts before workflow recovery, work is retained if salvage inspection or a snapshot fails, and local credentials and exe.dev grants renew throughout an attempt.
- 7882203: Adds an `ssh` worker kind for any Linux machine that the orchestrator connects to over SSH (ADR 0026). In `usine.yaml`, an `ssh` worker takes `destination` (`user@host` or an SSH configuration alias), optional `identity_file` and `port`, and `root`, the directory for `workers/<name>` on the machine.
  
  `WORKER_KINDS` in `@usine/core/worker` adds `"ssh"` with the `SshDestination`, `SshPort`, `SshIdentityFile`, and `WorkerRoot` schemas, `Worker` in `@usine/config/factory` is a union of `LocalWorker`, `ExeDevWorker`, and `SshWorker`, and `@usine/executor/ssh` is a new adapter. Each attempt's token is written next to the worker's checkouts with mode 600 and removed when the attempt ends; all attempts on a worker run as one SSH user and can read each other's tokens (#231).
  
  `@usine/orchestrator/ssh` composes the engine with the SSH executor and exports `sshWorkersOf(config)`. `runtimeLayer` and `operatorObservationLayer` move from `@usine/orchestrator/local` to `@usine/orchestrator/runtime`, and `runtimeLayer(instanceDirectory, instance)` no longer takes local executor options and selects the SSH executor when every worker is `ssh`. The exe.dev adapter's span and log names change to `RemoteExecutor.*` and "remote".

### Patch Changes

- d866d8f: Adds `item` to `ApprovalNeed` in `@usine/orchestrator/operator`: the item that the waiting run would work on, or null if no board card shows it.
  
  Restyles the web UI with Catppuccin Mocha, Inter, and JetBrains Mono. **Needs you** shows each approval with its loop and task, and the board lists label lanes first, collapses Unmapped and closed-item lanes, keeps lane headings visible while scrolling, and labels the arrow between two lanes with the loops working in the left one.
- 0fc7e8f: An attempt reports when its worker stops responding or a child can't reach its model provider. These reports don't stop or fail the attempt.
  
  Adds the payloads `WorkerUnresponsive`, `WorkerResponsive`, and their union `WorkerNotice` to `@usine/core/attempt/channel`, and the session events `ProviderRetrying` and `ProviderRecovered`, with the `ProviderRetries` count, to `@usine/core/agent/session`. Adds `notify` to `AttemptRuntime` in `@usine/durable/attempt-runtime`, which records a `WorkerNotice` in the transcript, and adds both worker payloads to `TranscriptPayload` in `@usine/orchestrator/operator`.
  
  On SSH and exe.dev workers, the executor probes the worker over a new SSH connection every minute, with `ConnectTimeout=20` and a 45-second limit. The run page shows the reports as yellow lines, and the current activity says what isn't responding and since when.
- 4970fc4: The board card menu offers **Run again** when the task's latest run succeeded or was canceled. The event of the new run links to the run it ran again.
- 0275eff: Adds attempt end times: `Attempt.endedAt` in `@usine/core`, an `ended_at` column in `usine_attempts`, and `AttemptView.endedAt` in `@usine/orchestrator/operator`. Attempts that ended before this change have no end time.
  
  The board shows each lane's labels, in their GitHub colors, and item states under its name. A card shows a run only while the run is open or failed and unresolved, with the time since the run opened, its current attempt started, or it failed, and the card menu lists only the actions that apply.
- a386108: Adds `BoardTaskView.loops`: the loops, paused ones included, whose trigger matches one of the task's items. `OperatorObservation.layer` provides `LoopMatches` to the overview.
  
  On the board, a card whose item is on the overview's **Not moving** list shows the reason and the action that moves it again. The arrow between two lanes lists the loops whose trigger matches a task in the left lane and marks paused ones.
- 39a0fae: `usine up` checks its HTTP port before it opens any store or resumes any attempt. If the port is in use, it exits and shows the listening process's id when `lsof` finds it.
- 425e240: A message to a working child shows as queued until the child reads it, as for a delegating parent. The run page and drawer show it as "Queued until the child finishes its current step".
  
  `RunningSession.intervene` in `@usine/agents/runtime` takes an `OnDelivery` callback and returns `InterventionState.queued` for a message that the harness reads at its next boundary. A child emits `SessionResumed` only if it was idle or paused. The durable attempt runtime records queued input in `AttemptRecordDoc.queuedInputs` and sends a second receipt, `InterventionApplied` or `InterventionRejected`, and the `@usine/durable/testing` stub child queues messages and adds `readQueued`.
- d062b4d: Fixes Claude children failing when two attempts start on one worker and share its Claude login. A Claude child whose first turn fails with `Failed to refresh OAuth token: another Claude Code process ...` without spending tokens restarts after 15, 30, then 60 seconds.
  
  Adds `ClaudeLoginLock` and `ChildRequest.worker` to `@usine/agents/runtime`, and exports `claudeLoginLockLayer` from `@usine/executor`. `claudeChildLayer`, `claudeChildBackendLayer`, the local, exe.dev, and SSH executor layers, the `@usine/durable/live` `layer`, and the `@usine/orchestrator` worker compositions require `ClaudeLoginLock`. Provide one `claudeLoginLockLayer` to both the executor and the attempt runtime.
- af28e0e: Adds an optional `at` to `Comment` in `@usine/core/step/result`: the time GitHub says the comment was posted. `TaskCommentView` in `@usine/orchestrator/operator` replaces `at` with `postedAt` and `attemptEndedAt`, and the task page dates comments and reviews by when they were posted.
- af28e0e: An attempt that fails or is canceled records the comments and reviews it posted on its run's item, and the task page lists them for every ended attempt.
  
  Adds `Attempt.comments` and `AttemptChannel.Sink.comments` to `@usine/core`, `harvestPostedComments` to `@usine/core/step/harvest`, and `RunStore.recordComments` with a `comments_json` column in `usine_attempts` to `@usine/engine`. `TaskView.comments` in `@usine/orchestrator` includes these comments, newest first.
- 40097d3: **Needs attention** reflects a run action sent from any page: while an approval or cancel is in progress, the entry's buttons are disabled and show the action, such as "Approving…", and the entry disappears when the action succeeds. An approval refused because the run already moved on shows no error on the entry.
- de1b041: `usine up` locks the instance folder with `.usine/instance.lock` until every store closes. A second `usine up` in the same folder exits with a nonzero status before it opens any store and shows the running process from `.usine/instance.pid`.
- 75a4fcf: The web UI opens on the desk instead of the Projects list. The desk shows **Needs you**, **Running now** (attempts in flight, with connectivity warnings), **Not moving** (matched items with no running attempt, each with the reason and the action that moves it again), **Last outcomes** (the 10 most recently closed runs), and each worker's slots and last preflight; the sidebar lists projects under a Desk entry.
  
  Adds `RunReader.sightings` (`LoopSighting`), `OperatorObservation.desk` (`DeskView`), the `LoopMatches` service, `PollCycle.repositoryPolls`, and `GET /api/desk`, which also responds in setup mode. A not-moving item has one reason: `AwaitingApproval`, `SuppressedForOperator`, `CycleBudgetUsedUp`, `RunFailed`, `ClosedUnchanged`, `LoopPaused`, `QueuedForWorker`, or `AwaitingPoll`. `OperatorObservation.layer` requires `ExpressionEngine` and `WorkerStatus`, and `WorkerStatus.idle` serves a process that runs no attempts.
- 990612d: An operator message to the Pi parent places a hold, as on a child (ADR 0018, amendment of 2026-10-19). After the parent answers, it waits for another message or **Release parent** instead of ending the attempt; a steer places no hold, and a message to a parent that waits on a child is queued until the child returns.
  
  Adds `InterventionState.queued` to `@usine/core/attempt/channel`, with a second receipt that reports delivery or `InterventionRejected`, and `AttemptReport.answeredOperator` and `harvestedResult` to `@usine/durable/attempt-runtime`. An attempt whose parent ended on its answer to the operator, with no commit, pull request, or comment, fails with `AgentFailure`, and the runaway guard's wall-clock ceiling pauses while the parent is held.
- 4d4c6bd: Pins `@effect/platform-node-shared` to the version of `effect` these packages pin. Fixes `ERR_MODULE_NOT_FOUND` from the Node entry points and the `usine` command when a plain install resolved a release that needs a newer `effect`.
- 5870baf: Rewrites error messages, API errors, CLI output, and web UI text in the Google developer documentation style. Messages name the problem and the fix, use lowercase common nouns, and quote names from configuration, such as `worker "eu-one"`. The startup line in setup mode is now `usine is running in setup mode at …`.
- d0944ca: Expected failures of a `usine` command print one plain message instead of an Effect cause: an invalid `usine.yaml` shows the file, stage, and key, and a failed worker preflight shows the worker, check, and cause. Defects still crash with their full trace.
- 046d10b: Rewrites the web UI copy in short plain words. The home page is **Overview**, with **Needs attention**, **Running**, **Stalled**, and **Recent runs**; stall reasons are short fragments such as `Waiting for a free worker slot`; glossary nouns are lowercase in sentences; and menus say **Open run** and **Cancel run**.
- 0dac1bd: `usine up` logs a warning with the file, stage, and message for each loop or agent file it left out, and **Needs you** lists each one as a `ConfigFileNeed` (`@usine/orchestrator/operator`).
- 8c6a3aa: `/api/overview` and `/api/desk` respond in under 200 ms when polled together on a board of 500 items and five loops, down from over 700 ms each. `MarcbachmannCelLayer` builds each cel-js environment once and caches each expression's check result and parsed form.
  
  `ExpressionEngine` adds `evaluateBooleanEach`, which checks a condition once and evaluates it on many contexts, with failures kept per context; implementations of `ExpressionEngineService` must provide it. `LoopMatches` uses it.
- 1d94c11: The run page's reader keeps following a live run when you press End, Space, ArrowDown, or PageDown, or scroll down at the latest message.
- 4f6611b: The run page's reader keeps following a live run when you scroll a long tool output at the latest message.
- ebfb373: A child's harness failure, such as a failed Codex turn, ends the attempt with `AgentFailure` and no longer suppresses the item. Only `[usine:blocked]` ends an attempt with `BlockedFailure`.
  
  `@usine/agents/runtime` adds `FAILED_MARKER` (`[usine:failed]`), which `reportText` writes for an `AgentResultError` and `reportedOutcome` reads back. The `@usine/durable/testing` stub child adds `fail`, and the run page's reader hides the marker.
- 39f8d4b: `usine up` reloads the instance folder on `SIGHUP`, `POST /api/instance/reload`, or **Reload configuration** on the Loops page, including in setup mode, and `SIGHUP` no longer ends the process. A refused reload returns 422 `FactoryConfigError` for an invalid `usine.yaml` or 409 `RestartRequiredError` for a changed `workers` or `webhooks` block.
- 419bbd7: A reload whose new or changed agent's brain fails worker preflight returns 409 `ReloadPreflightError` and keeps the running configuration. After an accepted reload, polling starts at once.
- af28e0e: A refused `POST /api/instance/reload` returns the refusal's typed fields with `error` and `message`: `blocks` and `fields` for `RestartRequiredError` (409), `agents`, `workers`, and `cause` for `ReloadPreflightError` (409), and `file` and `stage` for `FactoryConfigError` (422). The Configuration section lists what the refusal names, each linked to its page.
  
  `@usine/orchestrator/operator/http` exports `RestartRequiredRefusal`, `ReloadPreflightRefusal`, `FactoryConfigRefusal` (`ReloadRefusal`), `ReloadPreflightFailure`, and `reloadRefusal`, and the derived client decodes a refused reload into one of them.
- ba8e26f: A reload resizes, adds, and removes workers, and its response lists the changed workers. A `workers` change that needs a restart returns 409 `RestartRequiredError`, and a new worker or slot that fails preflight returns 409 `ReloadPreflightError`.
- 7a5249f: While a worker that a reload removed still runs attempts, its **Worker not configured** entry in **Needs attention** shows how many and offers **Discard leftovers** only after they end. Adds `UnconfiguredWorkerNeed.running` and `RunReader.attemptsByWorker` (`WorkerAttempts.running`).
  
  `RunEngine.discardLeftovers` and `Operator.discardLeftovers` fail with `LeftoversDiscardRejectedError` for a worker that is declared or still runs attempts, and `POST /api/workers/:worker/discard-leftovers` returns 409 with it instead of `{ ok: true }`.
- f966404: An operator retry of a failed run, plain or edited, fails with `RunRetryBlockedError` (status 409 in the API) while another run of the same loop and item is open.
- e5d9483: Rewords the `--allow-volatile-instance` help and the TSDoc for `VolatileInstanceDirectoryError` and `volatileRoot`.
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
- 40194a0: The run page's **Resume this session** block gives a command that you can run from your own terminal, also for an attempt on an SSH worker: `cd -- '<cwd>' && claude --resume '<id>'` (or `codex resume --`), wrapped in `ssh -t <destination>`, with `-p <port>` if set, for an SSH worker. **Copy command** copies it as one line.
  
  `AttemptView` in `@usine/orchestrator/operator` adds `workerAccess` (`WorkerAccess`): `LocalWorkerAccess`, `SshWorkerAccess` with `destination` and `port`, or null if `usine.yaml` no longer declares the worker; an exe.dev worker reads as `SshWorkerAccess` to `<name>.exe.xyz`. `OperatorObservation.detail` and `Operator.detail` take the loaded instance as their first argument.
- 34dec09: Adds `OperatorObservation.task(instance, repository, item)` to `@usine/orchestrator/operator`, which returns the `TaskView` of the task that contains the item: its items, lane, runs, and recorded comments and reviews. It covers the project's 500 newest items, fails with `BoardItemNotFoundError` or `BoardProjectNotFoundError`, and is served at `GET /api/projects/:owner/:repository/tasks/:item`, also in setup mode.
  
  The web UI adds the task page at `/projects/<owner>/<name>/tasks/<number>`, with the task's items, runs, pull requests, and comments and reviews. Clicking a board card opens it.
- 1480ced: The tasks list appends the last run's time to the status, such as `Done · 28m ago`, and removes the Last run column. Elapsed time and cost show the figure alone, with a muted `*` and a tooltip when the real figure is higher, and the figure columns take only the width they need.
- af49fc2: The tasks list counts a stalled task as in flight only while an open run, a question or blocker, a used-up cycle budget, or an unresolved failure stalls one of its loops. Other stalled tasks sort with finished tasks by when their last run closed and keep the stall reason as their status, and the heading counts a task as needing attention only while a failed run or a suppression waits on the operator.
- f060b57: The tasks list shows only tasks with at least one run, finished ones included, and removes the Done toggle and `?done=1`. Each row shows the status, the loops that ran, the run count, the last run, the pull request, and the task's time, tokens, and cost; tasks in flight come first by when their run opened, then the rest by when their last run closed.
- 1a61d7e: The tasks list keeps each task title on one line in the width the other columns leave, with at least 416px for the title. Past that, Status and Last run wrap and Runs truncates.
- dda5892: `@usine/config/board` exports `isSettledItemState`, true for `issue-closed`, `pr-closed`, and `pr-merged`, which the board projection and the web UI's Done lanes use. `BoardTaskView` adds `updatedAt` and `pullRequest` (`BoardPullRequestView`); add both to code that constructs a `BoardTaskView`.
  
  The web UI adds a tasks list per project at `/projects/<owner>/<name>/tasks`, with each task's current item, state, lane, loops, run count, last run, and pull request, and a **Done** toggle (`?done=1`) for closed and merged tasks. The sidebar shows **Board** and **Tasks** under each project.
- d933ab6: Each package writes its `tsc -b` build info under `dist/`, so removing `dist` also removes the incremental state. The build info isn't published.
- 32651fd: Startup skips reconciling attempts recorded on a worker that `usine.yaml` no longer declares, logs one warning per start, and lists each such worker in **Needs you** as an `UnconfiguredWorkerNeed` with its attempt count. Declaring the worker again reconciles them at the next start, and **Discard leftovers** (`POST /api/workers/:worker/discard-leftovers`, `RunEngine.discardLeftovers`) stops tracking them without changing the worker.
  
  Adds `StepExecutor.workers`, `RunReader.attemptsByWorker`, and a `leftovers_discarded_at` column in `usine_attempts`.
- Updated dependencies [a3a230c]
- Updated dependencies [d866d8f]
- Updated dependencies [0fc7e8f]
- Updated dependencies [794a1cf]
- Updated dependencies [3ed742f]
- Updated dependencies [f060b57]
- Updated dependencies [0275eff]
- Updated dependencies [a386108]
- Updated dependencies [efdcf43]
- Updated dependencies [af28e0e]
- Updated dependencies [6672585]
- Updated dependencies [9464a41]
- Updated dependencies [9739f3a]
- Updated dependencies [425e240]
- Updated dependencies [d062b4d]
- Updated dependencies [af28e0e]
- Updated dependencies [56ce81e]
- Updated dependencies [7a6d96f]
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
- Updated dependencies [66f6b0b]
- Updated dependencies [eedf20c]
- Updated dependencies [ca2e7a5]
- Updated dependencies [ebfb373]
- Updated dependencies [291d428]
- Updated dependencies [3ed742f]
- Updated dependencies [a55d12d]
- Updated dependencies [b49ed35]
- Updated dependencies [8a0bcc1]
- Updated dependencies [81c048b]
- Updated dependencies [af28e0e]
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
- Updated dependencies [d0944ca]
- Updated dependencies [562ba5f]
- Updated dependencies [0dac1bd]
- Updated dependencies [72d0fae]
- Updated dependencies [8c6a3aa]
- Updated dependencies [99164fa]
- Updated dependencies [3f13b80]
- Updated dependencies [b601259]
- Updated dependencies [3ed742f]
- Updated dependencies [3088f0e]
- Updated dependencies [6d70b40]
- Updated dependencies [2729e91]
- Updated dependencies [ca2e7a5]
- Updated dependencies [ebfb373]
- Updated dependencies [a999ca0]
- Updated dependencies [39f8d4b]
- Updated dependencies [419bbd7]
- Updated dependencies [af28e0e]
- Updated dependencies [425e240]
- Updated dependencies [ba8e26f]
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
- Updated dependencies [cba7d35]
- Updated dependencies [36788c2]
- Updated dependencies [f060b57]
- Updated dependencies [8f43ed7]
- Updated dependencies [6764fa7]
- Updated dependencies [ec5c4d4]
- Updated dependencies [b99cdc8]
- Updated dependencies [cef956c]
- Updated dependencies [b99cdc8]
- Updated dependencies [466e711]
- Updated dependencies [1877119]
- Updated dependencies [ff148e0]
- Updated dependencies [40194a0]
- Updated dependencies [7853f53]
- Updated dependencies [7b157ff]
- Updated dependencies [7882203]
- Updated dependencies [ba8e26f]
- Updated dependencies [761099a]
- Updated dependencies [34dec09]
- Updated dependencies [f060b57]
- Updated dependencies [dda5892]
- Updated dependencies [d933ab6]
- Updated dependencies [32651fd]
- Updated dependencies [a3a230c]
- Updated dependencies [10ab5af]
- Updated dependencies [d98bef0]
- Updated dependencies [8665053]
  - @usine/config@0.3.0
  - @usine/orchestrator@0.3.0
  - @usine/core@0.4.0
  - @usine/durable@0.1.0
  - @usine/engine@0.4.0
  - @usine/expression@0.3.0
  - @usine/github@0.2.0

## 0.2.1

### Patch Changes

- 5828a95: Persists Claude and Codex child sessions, and the run drawer shows copyable resume commands. Protocol v6 needs the orchestrator and run host upgraded together; v3 to v5 transcripts stay readable.
- Updated dependencies [5828a95]
- Updated dependencies [8b9d544]
  - @usine/core@0.3.0
  - @usine/engine@0.3.0
  - @usine/orchestrator@0.2.1
  - @usine/config@0.2.1
  - @usine/github@0.1.2

## 0.2.0

### Minor Changes

- 8b6718d: Reworks the run conversation with expandable tool activity, live session status, transcript filters, and scrolling that keeps your position, and moves task, event, and attempt details to separate tabs.
- 388e59d: Adds `usine export-run <runId>`, which saves a run's detail, attempts, and transcripts to a new JSON file (set the path with `--output <path>`). Adds `RunReader.evidence(runId)` and the read-only `runReaderLayer(instanceDirectory)`.
- 83edd04: Adds `usine backup <path>`, which copies the runtime database, including committed WAL data, while the orchestrator runs, and never overwrites an existing file.
- aeb587f: Groups adjacent completed tools into expandable summaries and shows the active command or file with its elapsed time. File edits show their patch first.
- ef9fd20: Shows new conversation updates while you read earlier activity, and adds jumps to the latest message and to errors.

### Patch Changes

- ffc26c9: Completed tool groups show compact action summaries with file names and recognized test or build commands.
- 162b323: Records executor defects as non-retryable attempt failures with safe operator messages, and matches task relationships by canonical PR paths.
- c7c8a79: Expanded run tools use flat disclosure rows; code, terminal output, and diffs keep separate panels with copy controls.
- 5c47dc2: On SIGINT or SIGTERM, the orchestrator drains admitted attempts and defers queued work and retries until restart; a second signal forces a stop.
- f4f5938: Failed commands stay in their activity group, which shows an error count, and error navigation opens collapsed groups to show the failure.
- a36f46e: Adds `max_cycles` (default 3 per loop), a per-item cycle budget with an ask when it's used up and a reset in the UI and API. Agents that share a GitHub App identity review with comments and outcome labels.
- f42d393: Publishes the operator HTTP contract at `@usine/orchestrator/operator/http`; URLs, responses, and operator actions don't change.
- 354e598: Creates declared GitHub labels before polling and warns when board lanes or loop triggers use undeclared labels. Label names allow at most 50 characters and no surrounding whitespace.
- 7cf4887: Board moves refresh from GitHub and evaluate their loops at once instead of at the next poll, and moved cards stay in their destination through stale refreshes.
- 28ec315: Supports Codex CLI 0.153.4 and stops Codex child processes, including leftover background commands, before their sessions complete.
- 6b53a10: Simplifies run tool activity with indented groups and fewer separators, and file reads show a line range instead of offset and limit fields.
- dd81b60: Proposed board lanes are read-only. To enable moves, configure a lane map in `usine.yaml`; moves exchange only its labels.
- 2cfd65b: Serves the web app for direct requests to client-side routes, and still returns 404 for unknown API routes and missing static files.
- b628897: Groups linked issue and PR items into board tasks with their run history and run and attempt counts.
- 580a873: Each run conversation remembers its filter, open disclosures, and reading position across drawer closes and page refreshes.
- Updated dependencies [3f80f88]
- Updated dependencies [162b323]
- Updated dependencies [388e59d]
- Updated dependencies [5c47dc2]
- Updated dependencies [a36f46e]
- Updated dependencies [b9e38a7]
- Updated dependencies [83edd04]
- Updated dependencies [f42d393]
- Updated dependencies [333eacd]
- Updated dependencies [485f244]
- Updated dependencies [354e598]
- Updated dependencies [bd45cf4]
- Updated dependencies [7cf4887]
- Updated dependencies [dd81b60]
- Updated dependencies [e7adbd8]
- Updated dependencies [b628897]
- Updated dependencies [4c97cae]
- Updated dependencies [57a374f]
  - @usine/config@0.2.0
  - @usine/core@0.2.0
  - @usine/engine@0.2.0
  - @usine/orchestrator@0.2.0
  - @usine/expression@0.2.0
  - @usine/github@0.1.1

## 0.1.0

### Minor Changes

- 16e7212: Adds per-repository board lane maps, item and label projections from polling, live run data on board cards, quarantined item diagnostics, and lane label moves through the operator API.
- 24eef02: Adds CLI port overrides, help and version output, and occupied-port diagnostics to `usine up`. The operator API hides infrastructure causes and limits transcript reads, and the drawer loads more than 500 rows.
- ae86c6c: Adds `usine up` with a local UI that lists open and recent runs with their transcripts and offers approve, retry, cancel, pause, and unpause. Loop pause state persists in the runtime database.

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
- Updated dependencies [05937b8]
- Updated dependencies [3041f9d]
  - @usine/config@0.1.0
  - @usine/core@0.1.0
  - @usine/orchestrator@0.1.0
  - @usine/github@0.1.0
  - @usine/expression@0.1.0
