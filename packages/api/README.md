# @usine/api

`conversation.uploadAttachment` stores a file for an existing conversation and returns its reference. Send the reference in `body.attachments` alongside `body.text` with `conversation.postMessage`. For the first message, include `uploads` with `conversation.startConversation`. Each upload carries `name`, `mediaType`, and base64 `data`. Readers can fetch a file with `conversation.conversationAttachment`.

`PermissionRequestNeed` identifies a supervisor request the reader can answer. Open `conversation` to review the arguments and answer `request`. The entry stays visible until a member answers.

`BackgroundWaitNeed` identifies the run, item, attempt, and session, with the time the session answered and its latest background work. With `can.intervene.allowed`, send `ReturnAnswer` to the run’s `intervene` endpoint using the need’s `attemptId` and `target`. Cycle budget needs and desk entries report refunded runs separately in each loop’s counts.

The plugin manifest lists the factory events that the plugin receives across the instance. The `plugin.factory_event_skipped` message identifies the plugin, event kind, and sequence after six failed deliveries.

Run history includes `EffectAppliedView` and GitHub label changes. `EffectFailureNeed` can offer `usine.retry_effect`, also available as `retryEffect` with run ID and application ID. HTTP 409 `effect.not_retryable` reports the latest state.

The HTTP contract of a [usine](https://github.com/basaltbytes/usine) server: the API groups, the view schemas, and the wire errors that every client uses. The server implements this contract, and clients such as the web UI and the CLI build their typed clients from it.

The package depends only on `@usine/core` and `effect`, and imports no Node or platform module, so a browser bundle can import it. Supply the peer dependency `effect` at the pinned version.

The public `GET /api/versions` endpoint returns the server release, API package version, and 0.x contract fingerprint. A standalone client sends its own fingerprint in `X-Usine-Api-Version` and can connect across releases with the same contract. The bundled web UI and older clients send their release and require an exact match. The server rejects incompatible requests with HTTP 426 `api.version_mismatch`.

`POST /api/github/actions/rerun` accepts a `WorkflowRerun` with `repository`, `workflowRunId`, and `failedOnly`. The `operator.rerunWorkflow` endpoint requires project `operate` access. A `RunFailureNeed` with `incompleteWorkflowRunIds` offers a `usine.rerun_workflow` action for each ID.

A conversation turn's `state.usage` and its `SessionTokensUpdated` events can include `context`. The `used` count includes all input tokens in the latest request, including cached tokens. The `window` count gives the model's full context window in tokens.

Conversation events and run transcripts carry completed reasoning as `ReasoningOutput`. Its `text` field contains the full text supplied by the harness. Read assistant messages from `TextOutput`.

`operator.createIssue` sends `POST /api/projects/:project/issues` with `repository`, `title`, `body`, and an optional `toLane`. It requires `operate` on the project and returns the repository, issue number, and GitHub URL. The project's `can.createIssue` entry covers this operation.

`moveBoardItem` and `moveProjectItem` accept a writable lane ID such as `authored:Ready` or an exact, unique lane name in `toLane`. Lane errors include the number of writable destinations in `writableCount` and their comma-separated IDs in `writableLanes`.

`operator.checkUpgrade` (`POST /api/upgrade/check`) takes no body and returns the refreshed `UpgradeView`. It requires instance `admin` access. Use `operator.upgradeStatus` to read the cached result.

`conversation.unreadConversations` (`GET /api/conversations/unread`) returns `{ count }` for the calling member’s readable conversations. A conversation change invalidates the count and the list. Marking a conversation read updates only that member’s state and sends no change notice.

`conversation.archiveConversation` and `conversation.unarchiveConversation` (`POST` and `DELETE /api/conversations/:conversation/archive`) set the calling member’s archive, without a change notice. Each entry of the list has `archived`, which is null for a credential without a member. A message or failed turn after the archive ends it.

`TurnView.notice` is null or a catalog message to show above the turn. `conversation.session_restarted` says that the turn started a new harness session and sent the earlier messages again, `conversation.session_restarted_without_messages` that none of them fit the size limit, and `conversation.session_unconfirmed` that the turn ended before the harness confirmed the session.

## Agent tools

A run’s changes include `ToolActionView` entries for plugin actions. Each entry identifies the application, tool, arguments, start time, state, and any failure. A failed action has an `EffectFailureView` with moment `tool`. Clients can display it but cannot retry it.

## Item references

`LoopFileView.item` gives the branch access mode for item streams. The desk’s `BehindRun` stall reason identifies the blocking run in `runId` and its loop in `loop`. For retry and run again, `run.retry_blocked` includes `openRunId` and `openLoop`.

Use `RunView.item` for the source label and optional link. Treat its key as opaque. An item change target carries the source repository when one exists. `RunView.issues` lists verified issues opened by the run, and the task page of each issue names its origin in `openedBy`.

## Published artifacts

The npm tarball includes three files that describe the API.

- `dist/contract.txt` contains the first 16 lowercase hex digits of the SHA-256 digest of the normalized document and catalog. The build ignores the package version, documentation annotations, and object key order.
- `openapi.json` (`@usine/api/openapi.json`): the OpenAPI 3.1 document of the whole instance API, whose `info.version` is the package's version. An instance of the same release serves the same document at `GET /api/openapi.json`.
- `messages/en.json` (`@usine/api/messages/en.json`): the core's message catalog in English, `{ locale, messages }`, where each code has its ICU MessageFormat `message`, its `title` when a notice uses it, and `data`, the JSON Schema of its data. An instance serves the same shape, with the codes of its loaded plugins added, at `GET /api/catalog/messages`.

If you change the document or catalog, add a changeset for `@usine/api`. See [API compatibility](../../docs/releasing.md#api-compatibility).

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/api` | `UsineApi`, the whole instance API, from which a client builds its client and the server its OpenAPI document; `AccountApi`, the sign-in, setup, and provider groups that the server serves apart from the operator groups; `DocumentationApi`, the group of the OpenAPI document; `VersionsApi`, the group of the versions route |
| `@usine/api/versions` | `VersionsApi`, the public `GET /api/versions`, outside any versioned path, which answers `ApiVersions`: the server's `release`, the optional `contract` fingerprint (`ApiContract`), the `api` version of `@usine/api` that it runs with, and `major`, `revision`, and `minimumClientRevision`, which are `null` before v1; `ApiVersionHeader`, the name of the `X-Usine-Api-Version` header |
| `@usine/api/openapi` | `operatorOpenApi(version)`, the OpenAPI 3.1 document of `UsineApi` that the package ships as `openapi.json` and that an instance serves at `/api/openapi.json`, with `info.version` set to `version`; `PERMISSION_EXTENSION` (`x-usine-permission`), which names each operation's permission, and `STALE_ON_EXTENSION` (`x-usine-stale-on`), which carries each GET operation's `StaleOn`; `operationPermission(operation)`, which reads the first; `unmarkedOperations(document)`, the operations without a permission |
| `@usine/api/permissions` | The permission that each operation needs: `OperationPermission`; one table per group (`operatorPermissions`, `conversationPermissions`, `walkthroughPermissions`, `viewsPermissions`, `operationsPermissions`, `catalogPermissions`, `authPermissions`, `setupPermissions`); `operationPermissions`, every operation's by OpenAPI operation ID, which the server's route policy checks; the public paths (`publicOperatorPaths`, `publicAuthPaths`) and `versionReadPaths`, the two routes that answer a client of any version |
| `@usine/api/auth` | `AuthApi`, the sign-in and member group: `Member`, `GitHubUser`, `TokenName`, `OperationId`, the request bodies, `AuthenticationHttpPolicy`, the middleware that declares the shared errors, and `SqliteReaderState` of the health check |
| `@usine/api/setup` | `SetupApi`, the setup group: `SetupState`, `PersonalOption`, `SetupIdentityOutcome` with `RefusedRepository`, and the request bodies `IdentityRequest`, `ManifestRequest`, and `RestoreRequest` |
| `@usine/api/providers` | `ProviderApi`, the provider connection group: `ProviderStatus`, `ProviderTarget`, `ProviderLoginView` with `ProviderLoginState`, and the request bodies |
| `@usine/api/operator` | `OperatorApi` with its `operator`, `conversation`, `computer`, `walkthrough`, `views`, `operations`, and `catalog` groups, where `views` serves the web UI one read per page under `/api/views` and no MCP tool is built from it; `OperatorHttpPolicy`, the middleware that a server provides and a client ignores, which declares the shared errors; the error groups that each endpoint declares; the request parameters and payloads |
| `@usine/api/errors` | One class per API error code, such as `RunNotFound` (`run.not_found`, 404), built with `ApiError(code, status, fields)`. Each class has its `code`, `status`, and `data` schema; its wire form is `{ code, data, message }`, where `message` is the sentence that the catalog builds from `data`. `sharedErrors` are the five codes that every operator, sign-in, setup, and provider endpoint can answer (`access.denied`, `request.invalid`, `auth.unauthenticated`, `auth.cross_site_request`, `api.version_mismatch`), `apiErrors` lists every class, `authErrors`, `setupErrors`, and `providerErrors` the `auth.*`, `setup.*`, and `provider.*` refusals, `mergeRefusals` the `merge.*` refusals, `operationErrors` the codes of the operations route with `OperationRefused`, the 409 that carries an operation's own refusal with its code, data, and sentence, and `isApiError(error, code)` tells whether a value is the error of a code |
| `@usine/api/messages` | `catalog`, the core's message catalog: for each `CoreMessageCode` (the API error codes, the notices of the core's needs and of GitHub access problems, the failures that the core reports about plugins, the reasons of refused `can` entries, `operation.completed`, the label of each of the core's operations, whose code is its name, and the label of each run state, `run.state.<state>`), the schema of its data, its English ICU MessageFormat template, and a title for a notice's code. `catalogEntries` lists them, and `coreNamespaces` is the set of their first segments, which no plugin may take as its name. `renderCore(code, data)` renders an entry, `coreMessage(code, data)` gives the `Message` of a core code, such as a refused entry's reason, `apiError(type, data)` builds an API error whose `message` is its entry's sentence, `apiErrorMessage(error)` gives the `Message` of an API error, `mergeRefusalError` and `mergeRefusalReason` give the error and the `Message` of a `MergeRefusal`, and `accessProblemMessage` the code and data of an access problem's notice |
| `@usine/api/operations` | `OperationsGroup`, the `operations` group: `POST /api/operations/:operation`, through which a client calls an operation of a loaded plugin or of the core with the `parameters` and `repository` of its `OperationAction`, and `GET /api/operations`, which lists the loaded plugins' operations as `PluginOperationView` (name, plugin, label, permission, scope, confirm, and the JSON Schema of the parameters); and `OperationCallPayload` |
| `@usine/api/overview` | `FactoryOverview` with its `ProjectView`s; `OverviewSummaryView` with its `ProjectSummaryView`s; `NavigationView` with its `NavigationProjectView`s; `AttentionView`; and `ProjectBoardView`, a project as its board page shows it |
| `@usine/api/board` | The board of a project: `BoardView`, its lanes with their `totalItems`, tasks, and item links; `PagedBoardView`, a board whose lanes of settled items come without cards, with the `cardedItemKeys` of every card; `boardTaskRuns`, the runs that a card retains in run-opening order |
| `@usine/api/task` | `TaskSummaryView`, `TaskView`, and `TaskPageView`, a task as its page first shows it; `ItemView`; and the pull request merge views |
| `@usine/api/run` | The run views: summaries, details, attempts, failures, pages, GitHub changes, and usage. A run's `state` is `RunStateView`, the open union of `KnownRunStateView`: each state is `{ _tag, label }`, where `label` is the state's sentence, a `Message` |
| `@usine/api/transcript` | The transcript page of a run and the requests that read it |
| `@usine/api/desk` | `DeskView`: what each worker and loop is doing or waiting for, each stalled item with the `action` that unblocks it, and the `usage` so far of the runs with a running attempt; `DeskPage`, the desk capped at one page with the counts that it leaves out |
| `@usine/api/activity` | `ActivityPageView`, a page of the activity log: `ActivityEntryView`, the open union on `type` of `KnownActivityEntryView`, whose `summary` tells what happened in one sentence, and `ActivityItemView`, the issue or pull request of an entry |
| `@usine/api/needs` | `NeedView`, the open union of `KnownNeedView`, and each need, with the failures that they report. Every need has `attention`, the `AttentionKey` that a dismissal records; `projects`, the IDs of the projects that it affects among those the reader can read; and `notice`, the `Notice` with its code, data, severity, title, sentence, and buttons and `can`, the entries of its dismissal and of its buttons (`needCompletionKeys` names the four) |
| `@usine/api/configuration` | The configuration views: settings, loops, workers, agents with their `modelWarnings`, the summary, entities, revisions (`ConfigurationRevisionDetailView` with each change's text), and save progress; `ConfigurationDraft` and `ConfigurationDraftView`, a draft that the server reads without storing it; `ConfigurationCapabilitiesView` with its `StreamView`s, each with its CEL environment; and `FlowLoopJson`, the fields of a loop's form JSON that draw its label flow |
| `@usine/api/statistics` | The statistics views and their window |
| `@usine/api/conversation` | The supervisor conversation views and payloads |
| `@usine/api/computer` | `ComputerView`, one of the calling member's computers, and the `computer` group that lists, renames, removes, and checks them |
| `@usine/api/computer/link` | The messages of the WebSocket that a computer keeps open to run its member's supervisor turns: `ComputerMessage` and `InstanceMessage`, and the functions that encode and decode their frames, which refuse unknown fields; the limits of a link, `LINK_MAX_*`; `LINK_PROTOCOL`, the version in the first message, and `protocolMismatch`, which says which side to update; `LINK_PATH` and `sourcePath`. The link isn't in the OpenAPI document |
| `@usine/api/workers` | The machine and provisioner views |
| `@usine/api/upgrade` | `UpgradeView` and `UpgradeRequest` |
| `@usine/api/github` | `GitHubAccessView` and `GitHubIdentityView`; `AccessProblemEntry`, an access problem with its notice, which the access check and setup answer; and the GitHub records that views show: `AccessProblem` with its eleven variants, `AppIdentity` and `InstallationSummary`; `GitHubAccount` with `AccountType`; `AppSlug`, `AppId`, `TokenSource`, and `WorkflowAccess`. They have the JSON form and the identifiers of the `@usine/github` records; the server converts its records to them |
| `@usine/api/changes` | `ChangeNotice`: one notice of the change stream, with its `revision`, whether it is a `reset`, and the `changes` that it invalidates: `ChangeTargetView`, the open union on `kind` of `ChangeTarget` from `@usine/core/changes`. The table of what makes each read stale: `StaleOn`, the annotation that every GET endpoint carries, with its `Staleness` (`"never"`, or `StaleRule`s and whether a change of the UTC day refreshes it); `staleOn` and `staleOnAndDaily` build an entry; `staleness(api)` returns the table by `ReadKey`, the OpenAPI operation ID, such as `operator.detail` or `views.navigation`; `declaredStaleness(api)` returns each annotation as published; `unannotatedReads(api)` lists the GET endpoints without one; `isStale(entry, params, target)` tells whether a change makes a read stale, and `isStaleAfter(entry, params, notice)` whether a notice does, where a reset, or a change of a kind that the client doesn't know, makes every read stale except the `"never"` ones. A rule on the items of a repository reads the source repository from the change target |
| `@usine/api/catalog` | `MessageCatalogJson`, the format of `messages/en.json` and of `GET /api/catalog/messages`, with its `MessageCatalogEntryJson`; `messageCatalogJson(entries)`, which encodes catalog entries in it, each with the JSON Schema of its data, and fails with `MessageCatalogEncodingError` for data that has none; `ENGLISH`, its locale; `CatalogGroup`, the `catalog` group of `OperatorApi`, whose `GET /api/catalog/messages` answers the catalog of a running instance: the core's codes and those of every loaded plugin |
| `@usine/api/open-union` | `openUnion(members, common, { key })`: a tagged union whose last member matches any tag that the known `members` don't have, so that a client built at an earlier revision decodes a member that a later one adds. An unknown member decodes to `{ _tag: "Unknown", tag, ...common }`, drops the fields beyond `common`, and encodes back to its wire tag; a known tag whose fields don't decode still fails. `key` names the discriminator, `_tag` by default. The open unions of the contract are `NeedView`, `RunStateView`, and `ChangeTargetView`; an agent's `Harness` is a kebab-case string, so it is open too. Every other union is closed |

`@usine/api/web` exports `WebRoutes` for home, sign-in, setup, and task links. `@usine/api/desktop` exports the desktop origin and the authorization and setup return addresses. The authentication group declares browser approval, code exchange, and link consumption for device tokens. The setup group includes the manifest start page for clients without cookies.

## Supervisor event rules

The configuration view gives instance admins the supervisor `rules` with their scope, stream, pause state and current access status. `supervisorEventTurnsToday` counts turns queued by rules since midnight UTC.

## Plugin entries

The configuration view gives instance admins, in `plugins`, the names of the plugins that the configuration has an entry for, whether or not the server loaded them. `GET /api/configuration/plugins` lists the loaded plugins instead.
