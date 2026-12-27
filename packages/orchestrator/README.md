# @usine/orchestrator

`ConversationStore` keeps file bytes separately from message references. First-message uploads commit with conversation creation. `Conversations` checks follow-up references against the files of the same conversation before queueing a turn and loads the files again when the turn runs.

The core registers `usine.run` and `usine.need` alongside plugin streams. The need watcher compares the instance overview, including dismissed needs, before member filters. The supervisor gives each factory listener its own delivery fiber and durable cursor. The streams and other listeners continue while a listener retries.

Loop effects use the plugin registry. The orchestrator renders CEL expressions against the recorded payload and run context, then the supervisor calls the plugin. CI uses the same runner for saved green changes. Needs attention offers **Send again** for a failed application that ran after commit.

SSH worker views expose gateway slots, such as `anthropic-messages` and `openai-responses`, matching `gateway.llm_providers`, and a provisioner's `apiKeys`, the variable with each provider's key by provider ID. Cloudflare provider records use `anthropic` and `openai`.

Connects stored loop definitions to GitHub polling, the durable run engine, and the configured workers for [usine](https://github.com/basaltbytes/usine). [Operator surfaces](https://github.com/basaltbytes/usine/blob/main/docs/architecture/operator-surfaces.mdx) and [Run lifecycle](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx) describe the behavior in depth.

The platform-free entry points are `Orchestrator` (`/orchestrator`), the plugin registry and supervisor (`/plugins/registry`, `/plugins/supervisor`), the plugins' operations, settings checks, save checks, and webhook signatures (`/plugins/operations`, `/plugins/settings-check`, `/plugins/save-checks`, `/plugins/webhook`), the plugins' entries and secrets (`/plugins/host`), the loader's result and the contract adapters (`/plugins/loaded`, `/plugins/adapters`), the plugins' failures (`/plugins/source-failures`), and `Operator` with its request and response types (`/operator`). `Orchestrator.run` runs the plugins' sources through `PluginSupervisor` over the factory's `CurrentInstance`.

The orchestrator imports no plugin package. The server's loader loads the plugins that ship with it, `github` from `@usine/plugin-github` and `schedule` from `@usine/plugin-schedule`, and those that the instance declares under `plugins`, and provides what it did with each as `LoadedPlugins` (`/plugins/loaded`). The registry, the stream catalog, and the configuration's plugin catalog are built from the loaded plugins. Item projections record the name of their item's stream as their source.

0.x APIs can change between minor releases. Supply `effect` at the workspace's pinned version.

Operator usage reads use each session's recorded billing pool. Older sessions without a pool use the compatibility rule in `@usine/core/agent/session`. Usage, statistics, and pool warnings read the pools that the harness catalog declares from `BillingPools` (`@usine/core/agent/pool`), which the server provides: views list pools in catalog order with their labels, and price usage in a pool that isn't metered as an estimate. A pool that the catalog doesn't declare, such as one of a removed harness, follows the declared pools under its ID, and its price is an estimate because usine can't tell how it was billed.

Operator usage reads use each harness descriptor’s token price table when the session reports a token breakdown without its own USD cost. The configuration capabilities API includes harness display labels and saved-session resume commands from the same catalog.

Every attempt runs on the event-driven coordinator, which needs no model credential of its own.

## Agent tools

The scheduler snapshots each loop’s tools and budget when preparing an attempt. The server binds the selected tools to the plugin supervisor and supplies the event, work repository, item, and decoded bounds at invocation. Each handler has 30 seconds. The server truncates results over 24,000 bytes and reports them as errors. Reads stay in the session transcript. Failed actions appear in Needs attention without a retry action.

## Supervisor instructions

Each turn reads the supervisor brain and persona from the same instance settings snapshot. The prompt places the admin's Markdown before the data block and the member's message. Resumed sessions and turns that report permission outcomes receive the current persona, including an explicit reset when the admin clears it.

A turn with earlier messages and no session to reopen starts a new harness session. `Conversations` then puts the earlier member messages and answers before the prompt (`conversation/earlier.ts`), one JSON line each, for every placement and harness. The newest lines are kept whole up to 100,000 characters, and the text says how many older messages it leaves out. The stored turn has `restarted`: `starting` before the harness opens the session, then `replayed` when the harness reports the session, or `omitted` when no message fit. `turnView` returns the matching notice, and none while a running turn is `starting`.

## Orchestrator credentials

`Conversations.unreadCount` counts unread conversations in scopes the caller can read. The SQLite store groups counts by scope and uses the same read markers and unread rules as the inbox list. It skips loading message previews and turn records for the count.

`Conversations.archive` and `Conversations.unarchive` set a member’s archive of a conversation they can read. The store keeps the last message and the time of the archive, and moves the read marker to that message. An unarchive that finds no archive writes nothing and logs the conversation and member IDs at Info. `isArchived` ends the archive at a later message or a turn that fails after that time, so no write is needed when activity returns the conversation to the list.

`runtimeLayer` provides the supervisor's placement through `supervisorPlacementLayer`, which `supervisorPlacement(workers)` chooses once at startup and logs as `Chose where the supervisor runs`: with a local worker, `hostPlacementLayer` from `@usine/executor/supervisor`, which runs each turn on this host with the harness's own login and the first local worker's login lock; without one, the supervisor sandbox below. It is the only module that names both placements; conversations, the status, and the configuration view read the placement's `kind`, `tools`, and `refusal(grants)` as facts, and a conversation refuses a member whom the placement refuses before it stores anything. Before usine opens, `operatorObservationLayer` provides `supervisorPlacementBeforeStartLayer`, which reports the same kind and refuses turns.

A conversation can also run on a member's computer. `resolvePlaces` (`src/conversation/places.ts`) resolves each turn's place to a placement before the turn opens its seat: the one chosen at startup, or `computerPlacement` over the computer's link. Everything after that runs the same way for both. The turn's posting credential must pass `TurnAccess.usesComputers` there, as at the post, because a post can change the conversation's place after another one was checked; a turn that doesn't pass fails without reaching the computer. A turn whose computer has no open link, or has no place left (`Computers.takePlace`), becomes `Waiting`, holds the conversation's queue, and starts when the computer connects, when another turn there ends, or when a member moves it with `Conversations.move`. A move needs a mover and a poster that the placement admits, because the turn runs with the poster's access.

`Computers` (`/computers`) keeps each member's computers and their open links. The server calls `connect` with what the computer reported and a `LinkChannel`, which sends it encoded frames (`linkFrame`) and says whether its token is still `admitted`, and passes on what it says with `receive`. A new link of the same computer ends the older one as `replaced`, and a turn that finds the token no longer admitted ends the link as `unauthorized`. `computerPlacement` (`src/computers/placement.ts`) sends the turn, runs the tool calls that the computer forwards with the turn's own toolkit, passes its events to the turn's `observe`, and fails the turn when the link closes. It refuses a turn whose harness can't run by the computer's last report, fails one whose seat isn't open after `LINK_OPEN_MINUTES`, and fails a turn whose frames in both directions take more than `LINK_MAX_TURN_BYTES`, without sending the frame that goes beyond. It keeps a bounded number of messages, so a computer that sends faster than the instance stores holds back its own link. `ComputerStore` (`/computers/sqlite`, `/computers/memory`) stores the computers; one contract suite tests both.

In the sandbox, `runtimeLayer` gives the supervisor the model route of the first gateway declared by the SSH workers (`instanceModelRoute` in `src/model-route.ts`), and logs which route it uses. Failed openings release their resources and retry after a five-second cache expires. With a gateway, the orchestrator host needs no provider login. Without one, the supervisor's route is this host's: it adds the credential of the host's Claude Code or Codex login, which a local worker's attempts use too and **Settings > Provider connections** and `usine login` write, and sends model requests with undici, which follows no redirect. Restart after changing the selected gateway.

Without a local worker, the placement is the supervisor sandbox, `supervisorSandboxLayer`: one container per supervisor turn on this host, from `@usine/executor/supervisor`, with conversations under `.usine/supervisor/` in the instance folder, the attempt image, and the same model route, attached as `supervisor-<instance>` on a gateway. A host without Podman or Docker still starts: the sandbox reports why it is unavailable, the orchestrator logs `The configured supervisor is unavailable on this orchestrator` when `settings.supervisor` is set, and the configuration view's `settings.supervisor` carries the reason in `unavailable`. On this host's route, that reason also says when no host login holds a credential for the provider of the supervisor's harness, and how to connect one. `conversationsLayer` publishes a `configuration` notice for `instance` to readers at startup and each time that the sandbox becomes ready or gives another reason, so clients read the supervisor's status again. A message for the instance's supervisor after a failed startup check first runs the check again. Its `ownTools` carries the descriptor's reason when the supervisor's harness keeps all its own tools.

`supervisorSandboxLayer` starts preparing the image when the instance sets `settings.supervisor`, either at startup or on reload. Clearing the setting cancels any active pull or startup check and stops retries. Startup still removes leftover containers even when the supervisor is unset.

`supervisorSandboxLayer` supplies `settings.supervisorLimits`, or `SupervisorLimits` defaults, at startup. Restart after changing limits. Storage prerequisites and cgroup enforcement must succeed before a turn receives a seat; failures report supervisor unavailability without stopping the instance.

## Conditional approval

Loop approval accepts `required`, `none`, or a boolean CEL condition over the event
payload and repository. Polling, schedules, and Run again evaluate the condition
before submission. Evaluation errors require approval and emit a warning. Run
views and approval needs include the saved `approvalReason`, including label
actors when present. Existing runs retain their original decision.

## Operator

`SetupState` describes the GitHub App setup response shared by the server and web UI: missing credentials, installation, first sign-in, repository selection, or completion.

`Operator` provides run and board observation, transcript pages, label-backed board moves, approve, retry, cancel, and loop pause. `Operator.pause(loop)` and `Operator.unpause(loop)` take a project-qualified loop name, or a short name while it is unique, and resolve it before the permission check; a missing or ambiguous name fails with `LoopNotFoundError`. It returns typed data for consuming apps. Captured executor defects appear as `DefectFailure` with a safe message, without the original cause. `OperatorObservation` gives the same read-only projection without execution services, and also `configuration`, the `OperatorConfiguration` view, and `agents`, the names of the instance's agents. Both require `CurrentInstance` and read it once at the start of each call, so their members don't take the instance.

`Operator.setup(errorTag)` is the Operator while the GitHub App credentials are absent. It needs `OperatorObservation`, `AttentionAcknowledgements`, and `CurrentInstance`. It answers the reads of `OperatorObservation` and the attention dismissals, with the same `admin` check as `Operator.layer`. Its `overview` returns `NeedsSetupOverview` with `errorTag`, the tag of the credentials' load failure, so `Operator.overview` returns either form of `FactoryOverview`. Its other members, including `githubChanges`, fail with `BackendUnavailableError`.

`OperatorConfiguration.view(instance)` returns the instance folder as already parsed: each loop with its declared label changes (`LoopLabelsView`), including its named outcomes (`LoopOutcomeView`), and any undeclared labels in them, agent, worker, registered repo with its lanes, and the settings; every quarantined loop and invalid agent with its error; each loop's pause; each worker's slots, last preflight per harness, and Attempt container limits (from `WorkerStatus`); and each repo's labels as polling last read them. For an instance admin, an agent's `modelWarnings` has a message for its model, and one for its decision model, when no worker that listed the harness's models offers it. Startup, reload, manual, and machine preflights list the models of both providers. `WorkerStatus` keeps the last list per worker, harness, and provider. A preflight that fails replaces the lists of the providers that it checked before the failure and keeps the others. The view ignores the lists of a paused worker. A gateway's admin token appears only as its variable name. Worker configuration reads include `container.shmSizeMib` and `container.tmpfsSizeMib`; null selects the default scratch capacity.

`Operator.overview` keeps the latest polling and schedule failures visible after sibling work continues. Concurrent reads at one durable revision share a computation.

GitHub request failures appear in Needs attention after three consecutive failed repository poll cycles in this process. Deferred snapshot failures count toward this threshold while sibling items continue processing. The next successful cycle clears the entry and resets the count; rate-limit pauses do not increment or reset it. Configuration, expression, and persistence failures remain visible immediately. GitHub poll failures identify the failed operation in logs and Needs attention. Invalid responses include the decode detail, limited to 500 characters. Logs also include structured `operation` and `detail` fields when the error provides them.

Approval needs include the item's number, title, and GitHub link even when it has no board card. The overview reads those details from the stored item using the run's item key. Schedule runs and items without a readable stored projection have no item link.

`Operator.statistics(window)` and `Operator.runStatistics(window)` cache their computed views in memory for up to five minutes, separately for `7d`, `30d`, and `all`. Concurrent requests for the same view and window share a computation. Each request checks the store's projection revision: run closure, retry, failure resolution, and close-time changes invalidate cached views, as do item and budget changes. Reloading the instance also invalidates them. If the revision record is missing, requests bypass the cache. Debug logs report cache hits and misses with the window.

`Operator.layer` and `OperatorObservation.layer` require `ConfigurationStore` to read worker slot history. Worker utilization divides occupied attempt time by slot-time capacity over the selected window. It reads each worker’s configuration revisions and integrates each slot count over its duration. Revision 1’s count applies before the first revision; workers added later have no capacity before their creation, and removal gaps contribute none. The view’s `slots` field reports the current count. An instance without stored revisions uses its declared slot count.

First time right counts merged tasks where no loop succeeded twice on the same item. Every loop counts, including loops that rebase pull requests.

`GET /api/statistics/runs` includes `needsAttention.failureWait`, the median time from failure to the first recorded operator answer. `retryWait` and `resolutionWait` report those answers separately. A resolution followed by a retry counts once, as a resolution. Unanswered failures and older resolutions without timestamps contribute no wait.

### Overview and board

The overview joins the 500 highest-numbered stored items and every stored item with an open run into task cards in each repo's authored lanes. Task detail and board moves use the same selection. Items with open runs do not count against the history limit; linked items join when both projections are in this selection. Same-repo issue-closing links and saved run PR results join an issue to a PR. Repos without lanes get proposals from the label catalog, including unused labels and repos without items. Items matching no source go to a read-only `Unmapped` lane; label matches beat state sources. Each card keeps every saved run on its items, oldest first.

The newest open run sets the current item; between runs, an open PR, then the latest settled PR, replaces the issue. Its labels and state pick the lane, so a task whose PR is in review stays put when the issue loses its trigger label. While the newest open run is `Running` on an open item, the card goes to the first label lane matching the item's current labels; if none matches, to the first label lane matching the labels in that run's event payload (`RunReader.events`), until the run ends; if neither matches, the item's state decides. `Operator.task` places tasks the same way, and `Operator.moveBoardItem` records the lane the card left.

A card also has `pullRequest` (the open PR, else the newest merged one) and `usage` from `RunUsageReader`: ended attempt time, working attempts' starts, and tokens and dollars per billing pool over its runs' sessions. A pool's dollars are its priced sessions'; `unpriced` marks a session in a priced pool without a price yet, such as a Claude session before its first result, so the cost is a lower bound. `ReadyOverview` and `NeedsSetupOverview` carry `webPages`, the instance's `settings.web_pages`, for every member; `SettingsView` carries it too. The overview is kept until the revision or instance changes, including its settings; token reports change neither, so each read re-reads working attempts' reports and re-sums cards whose runs used more.

A malformed item projection is quarantined and reported on the board and the needs-attention strip; valid items stay visible. A failed declared-label creation is a repo preflight finding and doesn't block triggers.

`Operator.createIssue` checks project membership and resolves an optional writable lane before posting the issue and its labels together. It stores the issue for board and task reads and asks the GitHub source to evaluate matching loops. A supervisor request checks the same destination before storage and requires a one-time answer.

For board moves, `Operator.resolveWrite` checks the item and lane after checking read access. It resolves a lane ID first, then a unique name, and returns the writable lane ID in the request. The operator checks the board again when the move runs. Both `BoardLaneNotFoundError` and `BoardLaneReadOnlyError` carry the board's `writableLaneIds`.

`Operator.moveBoardItem(move)` accepts authored label-backed lanes, adds the target lane's labels, and removes only labels the authored map owns, even with a stale snapshot or truncated label connection. Proposed lanes are read-only (`BoardLaneReadOnlyError`); define the project's [`lanes`](https://docs.usine.dev/reference/configuration/projects/#lane) to enable moves; the revision applies live. Every attempted label write, including an uncertain or partial failure, queues an item hint: the poller fetches the snapshot, places it, and evaluates its loops at once unless GitHub requested backoff.

Board move rejection errors derive diagnostic messages from their repository, item, or lane fields, which the server logs; the HTTP response is the API error of the failure's code, with those fields as its data.

### Polling summaries

`Operator.overview` and `Operator.desk` return `RunSummaryView` and `AttemptSummaryView` for project histories, board cards, and desk entries. These records retain state, actions, timing, and failure details. Read `Operator.detail` or `Operator.task` for task prompts and result messages; run detail also includes the event payload and transcript.

### Run detail

Machine views report `preparing` while a provisioned machine runs preflight and prepares its attempt image and shared caches. Queued runs retain their machine on the overview during this state.

A `GitHubPushFailureView` shows a refused push in the run's attempt outcome and Needs attention. Its message includes the repository, refused ref, GitHub's diagnostic, and the single-repository installation token scope. The attempt's salvage still identifies the retained checkout.

`Operator.detail` takes distinct cold, live-tail, and earlier-page requests. A cold read keeps the newest 500 rows per attempt, with an earlier cursor per truncated attempt for paging back. A live tail returns at most 500 rows across the run and advances its cursor from the last row. Each response also has:

- the newest attempt's worker;
- `run.agentBrain`: the saved agent definition's harness, model, and effort, which Retry reuses, including any edit-and-retry amendment;
- `agentDefinitionChanged`: whether the loaded agent definition differs from the saved one (false if the agent is no longer loaded). Edit and retry takes the current loaded definition, even when the task and agent name stay the same, and `Operator.retryWithCurrentAgent(runId)`, at `POST /api/runs/:runId/retry-with-current-agent`, retries with the run's effective task and that definition, or fails with `RosterAgentNotFoundError` if the agent is no longer loaded;
- `RunDurationView`: ended attempts' time, the running one's start, and how many ended without a recorded end or transcript row;
- `RunUsageView`: each session's highest token report, summed per session, pool, and run, at the harness's price or, for a Codex session, at OpenAI's API rates for its token breakdown (`@usine/agents/openai-prices`), as an estimate in a plan pool. A Codex model without rates stays unpriced, with one warning per model. Pools come from `sessionPool` (`@usine/core/agent/session`), so a Claude Code child on its gateway's API key counts in API keys at the model's rate. Ended attempts' reports are kept in memory until restart, so polling reads only the attempt in flight.

A `FailedAttemptView` in a run detail read has `report`, the final report that the failed attempt kept: a successful report without an outcome that usine could apply, or the report that handed off to CI before CI failed, timed out, or ended incomplete. Run lists and other failures have null. Each `AttemptView` has `start`, the last reattach time, and `workerAccess`: `LocalWorkerAccess`, `SshWorkerAccess` with `destination` and `port` from `usine.yaml` (exe.dev reads as `<name>.exe.xyz`), or null if the worker is no longer declared. `detail`, like the overview, task, and desk reads, uses the current instance. `Operator.retry`, `Operator.retryWithCurrentAgent`, and `Operator.editAndRetry` pass the instance's `operator` login to the next attempt. `ConfigurationFailureView` has the `agent`, `harness`, and `model` of a configuration failure. `MissingLabelsFailureView` has the message of green CI on a wait that lacked a loop's label changes.

### Activity log

`Operator.activity` reads a page of the log of `@usine/engine/activity` with the entries that the caller can read, each with a sentence from `activitySummary`. An entry without a repository needs `read` on the instance. An entry whose item is stored in a repository that the caller can't read, or has no usable title or URL, has no item.

`gitHubItemActivityLayer` (`src/activity/item-activity.ts`) compares the stored and the new payload of an issue or pull request. It logs an item that it sees for the first time only if the item was created in the last ten minutes, so a new repository doesn't fill the log. Each label difference between the two payloads is in a `labels.changed` entry. A read gives one entry for each actor and, when the actor is an agent, one for each of its runs, because an entry has one run.

`src/activity/labels.ts` finds the actor of a label change. If usine's account made it, or it's a removal, the last board move or applied effect that asked for it in the ten minutes before made it. A board move gives its member, and an effect gives the agent and the run. A board move counts until GitHub's answer to it, or for 60 seconds while it has no answer, and the answer doesn't need to be an acceptance. The account that the move recorded decides whether usine set a label, then the account that usine has now, and then the account's type. Without such a write, the actor is usine for its App, or the account that GitHub gives.

Only GitHub's answer to a board move adds `item.moved`, never a label difference. `moveBoardItem` records the account that it writes as, and `BoardMoves.answer` stores the answer and the entry in one transaction. If that fails, `moveBoardItem` tries again in the background. A refused move, or one whose answer usine never stored, has no `item.moved`.

A payload that doesn't decode gives a warning and no entries.

### Task

`Operator.task(repository, item)` accepts any issue or pull request on a task card. It returns a `TaskView` named for the earliest issue, or the earliest pull request if the task has no issue. Task reads and merge checks find the card in the same cached overview as the board. The card supplies the lane, title, current item, and member order. The reader loads the stored items and complete run history for those members, including runs outside the overview's recent window. An item absent from the board fails with `BoardItemNotFoundError`.

Each item includes its state, labels, and base conflict. Runs appear newest first. Each run lists its comments and reviews newest first, with GitHub's post time when available and the attempt's end time. These include a succeeded attempt's `Comment` facts and a failed or canceled attempt's recorded comments.

`Operator.taskSummary(repository, item)` returns a `TaskSummaryView` and skips reading comments, attempt changes, run lanes, and outputs. `GET /api/projects/:owner/:repository/tasks/:item` serves the summary. `GET /api/views/tasks/:owner/:repository/:item/history` serves the full task.

A task lists in `merges` the pull requests that members merged through usine, oldest first, and an open pull request with a recorded merge reads as `pr-merged` until polling stores the merge.

### Merges

`Operator.mergePullRequest({ repository, pullRequest, head, method })` needs `maintain` on the repository's project and merges through `PullRequestMerger` (`merge/merger.ts`). It reads the task and the pull request on GitHub, and refuses with `MergeRefusedError`, whose `refusal` names the first reason in this order: the pull request is closed or merged, its head isn't `head`, its head branch matches one of the project's `releaseBranches`, it is a draft, it conflicts or GitHub hasn't computed whether it can merge, no check has reported on the head, a check other than usine's own check runs is pending or failed, a run of the task is `Queued` or `Running`, the repository doesn't allow the method, or the method isn't the optional `method` that the caller confirmed. The method is the repository's `mergeMethod` when set, else squash when the repository allows it, else merge, else rebase. It logs the member before the merge request, and the merge and its record in `PullRequestMerges` run uninterruptibly. It then deletes the head branch unless it is a fork's or GitHub deletes it itself (the adapter also keeps the default branch, a protected branch, the base of an open pull request, and a branch that moved), and hints a poll of the pull request. A failure to record the merge or delete the branch is logged and doesn't fail the merge. `Operator.mergeCheck(repository, pullRequest, head)` returns `PullRequestMergeCheckView` with the method and the refusal without merging, for a caller who can read the project. A supervisor turn's merge is a permission request that no standing grant covers. API: `GET` and `POST /api/projects/:owner/:repository/pulls/:item/merge`.

### GitHub changes

`Operator.githubChanges(runId)` returns `RunGitHubChangesView`: per attempt, the labels added and removed, comments, and submitted reviews on the run's item, oldest first. It reads the timeline through `GitHubItemHistory`, matches the bot of each attempt's configured worker kind, and gives each to the attempt at work when GitHub recorded it, from its start second to its end (or now). An attempt that ended before end times were recorded ends at its last transcript row. Local, SSH (including provisioned), and Cloudflare workers write as the instance App; exe.dev workers write as `exe-dev-github-integration[bot]`. A change during overlapping attempts with the same bot belongs to neither and is logged. Another exe.dev VM writing during an attempt's window can be attributed to that attempt because the integration bot is shared. If an attempt's worker is no longer configured, its writer is unknown: the reader logs this and omits its agent changes.

usine writes a loop's declared label changes with the instance App too, and the engine records each in `EffectApplications`. A timeline label change that a record sent the same way, from 1 second before to 10 seconds after the record's second, belongs to usine: it leaves the agent's list, and appears as `LoopLabelsChanged` with its moment and the labels that changed, in the attempt that applied it. A record with no label change on the timeline, such as labels already in the requested state, doesn't appear.

Board moves use the instance App, so `moveBoardItem` records each move in `BoardMoves` (`@usine/engine/board-moves`) before sending labels, and doesn't send a move it can't record. A timeline label change that the move sent the same way, recorded from 1 second before to 10 seconds after the move's second, belongs to the move: it leaves the attempt's list, and the move appears as `BoardMoved` with its lanes in the attempt at work then. A move with no label recorded, such as a refused write, doesn't appear. Moves from before recording existed still read as the agent's.

One read asks GitHub once per distinct bot, including the App for board moves, from the earliest uncached attempt's start. The reader caches results in memory a minute after an attempt ends, by attempt, bot, and the full configured worker-to-bot mapping. Adding, removing, or changing another worker's bot recomputes attribution because that worker can have an overlapping attempt. Reordering workers preserves cached results. Schedule runs have no item and list no attempts. API: `GET /api/runs/:runId/github-changes`; a gone item returns 404 `GitHubItemNotFoundError`.

### Cycle budgets, run again, and failure resolution

The overview builds each need as a fact (`NeedFact`, `operator/needs/fact.ts`), and `partitionNeeds` completes it with its attention key, the projects that `needProjects` finds, and the notice that `needNotice` writes (`operator/needs/notice.ts`, one code per need kind): it derives the data of the code's entry in the catalog of `@usine/api/messages` and renders the title and the sentence from it. `needProjects` gives the projects of the repositories that a need names, and every project for the GitHub token need, a GitHub access need whose problem names no repository, and failing access checks. `needRepositories` still decides who receives a need, and `filterOverview` computes each project's status from the needs that the caller receives. Access problems carry the notice that `accessProblemNotice` (`src/github-access/explanation.ts`) renders from the catalog, with a button that opens the fix; `accessProblemText` gives the same title and sentence as plain text, with the fix's address, for conversations, attempt failures, and logs. A `SourceFailureNeed`'s notice carries the code, data, severity, title, and sentence that its source built from the catalog, and its repairs as buttons; a failure without a repository affects no project.

CI reconciliation compares failed check runs and commit statuses with their counterparts on the base head. When all report `failure` there, the CI fix task names the checks and base commit. The fix qualifies for one of three refunds per item and loop between budget resets.

Cycle exhaustion is a `CycleBudgetNeed` in the overview and marks the card as needing attention. `Operator.resetCycleBudget` answers the exact ask at `POST /api/cycle-budgets/reset` with `{ "askId": "…" }`. It returns the CI fix event IDs that the reset replayed in `replayedCiFixEventIds`, and the web app reports their number in a toast. A stale or differently answered ask returns 409. The reset needs `operate` on the project of the ask's repository, also when the ask is already answered, so a repeated reset returns an empty list to a project operator as it does to an admin. A permission request for an ask that isn't open is refused. GitHub delivery of these asks is [#36](https://github.com/basaltbytes/usine/issues/36).

After a reset, polling restarts the repo cursor, fetches current items, and evaluates active loops before opening runs. It retries a failed refresh. Each item fetch captures its budget generation, so a reset supersedes in-flight observations, and new events use the current loop configuration. A reset whose repository is no longer configured is acknowledged on the next poll.

For a blocked CI fix, the next poll rechecks the recorded failed head and admits the saved event without a trigger label:

- A newer push, green checks, or a closed PR revokes the event.
- A paused loop keeps it queued. `Operator.unpause` rechecks the queued CI fixes in the background without waiting for the next reconcile.
- When its run opens, the fix takes approval, agent, models, permissions, CI policy, and cycle limit from the fix loop's current configuration. Approval expressions evaluate the payload saved with the event.
- The saved event keeps its failure diagnostics, inherited label changes, and prompt across restarts. Its generated CI instructions are stored apart from the prompt, so a recheck replaces them with the current policy's instructions.

A failed run in Needs attention carries `outcomePick` (`OutcomePickView`) when its last attempt reported success without an outcome that usine could apply: the failed attempt and the loop's outcomes, which `Operator.pickOutcome(runId, attemptId, outcome)` and `POST /api/runs/{runId}/pick-outcome` close the run with. `RunView.pickableOutcomes` lists the same outcomes, and each `SucceededAttemptView` and `FailedAttemptView` in a run detail read has `outcome`, the loop outcome that usine applied for its report. It carries `labelChangeFailure` (`LabelChangeFailureView`) when GitHub refused a label change that its loop declares for the failed attempt, such as the change of its question or blocker: the moment, the labels, and GitHub's reason. The key is absent otherwise, so other entries keep their attention revision. `engineItemChecksLayer` includes `loopEffectsLayer`, which reads the current loop, binds its effects using each plugin’s plan, and sends writes through the plugin supervisor.

A failed source run in Needs attention carries `fixRun`: the ID and state of the newest admitted CI fix run that hasn't been canceled or revoked. `fixRun` isn't part of the attention revision, so a dismissed failure stays dismissed when its fix run opens or changes state.

CI fixes bypass every trigger `if:` mismatch on an open PR while the recorded head still needs a fix, including draft status and excluded labels. Trigger mismatches still clear suppression, including unanswered questions. To keep queued fixes waiting whatever the trigger state, pause the loop.

The ask's `blockedLoop` identifies the most recently blocked loop. A later refused event changes the attention revision and raises a dismissed entry again; repeated sightings of each loop's recorded event preserve dismissal. The exhausted loop and reset identity stay unchanged.

Each poll cycle closes the ask of an item that is closed, merged, or gone from GitHub with the reason `ItemClosed`, without a reset, so the ask leaves the overview and the item keeps its budget. A failed run on such an item stays in `ProjectView.runs` with `canResolveFailure`, but the overview lists no `RunFailureNeed` for it, and it doesn't count toward `ProjectView.status`, the card's `needsYou`, or the run the card shows (`BoardTaskView.run`). `RunDetailView.settledItemState` gives the item's state. A waiting run on a closed item is revoked when its loop's `if:` stops matching, as with a label change. The overview lists no `ApprovalNeed` or `RunFailureNeed` for a run in a repository that `usine.yaml` no longer lists, which has no `ProjectView`.

`Operator.runAgain(runId, edit)` opens a new run for a succeeded or canceled run's item state, with the edit's task and roster agent and the loaded loop's step, approval, and cycle limit, as the `operator` login. It returns `Claimed` or `CycleBlocked` with the ask, and fails with `LoopNotFoundError` if the loop isn't loaded. API: `POST /api/runs/:runId/run-again` with `{ "task": "...", "agent": "..." }`. `RunView.canRunAgain` says when it applies; `RunView.runAgain` names the original run.

The overview and run detail show a waiting-for-stop reason when an unconfirmed parent stop blocks the item, including a stop from another loop.

`Operator.resolveFailure(runId, attemptId)` clears attention for the current failed attempt, at `POST /api/runs/:runId/resolve-failure` with `{ "attemptId": "..." }`. The resolution records its time and the instance's configured operator login. The failure stays in history with retry available; Needs attention, project status, and board attention reflect it, and a later failure asks again. For a question (`QuestionFailureView`) or blocker (`BlockedFailureView`), it lifts the loop's suppression of the item and gives the newest queued event its turn.

## What a member can do

`operator/can.ts` builds every `can` entry. The views carry the entries that an object's state gives (`runStateCan` for a run, `workerStateCan` for a Worker, `dismissalCan` and the completion of a need for a need, `mergeRefusalReason` for the merge check), and one `personal*` function per response (`personalOverview`, `personalProject`, `personalDesk`, `personalConfiguration`, and so on) rebuilds each entry of that response for a `Viewer`: a missing permission refuses it with `access.denied` before the state does, and a token's operation ceiling refuses it too. `Operator.viewer` gives the request's `Viewer`, and each read handler of the server personalizes its answer before the server encodes it, so a cached overview is shared by every member and personalized per request. `entryFor`, `instanceEntry`, `createEntityEntry`, and `converseEntry` give the same entries for the session's instance `can`. Each reason comes from `coreMessage` of `@usine/api/messages`, so its code has an entry in the core's catalog and its sentence is the one that the entry builds from its data; `access.denied` has the data of the API error, with the `operation` that the entry names and the `scope` of the missing permission.

## Operator HTTP

The HTTP contract is in `@usine/api`: `OperatorApi`, `OperatorHttpPolicy`, the wire errors, and the view schemas that the `Operator` service returns. A client calls it with Effect's `HttpApiClient.make` and an `HttpClient` layer; `apps/server` implements its groups with `HttpApiBuilder.group` and provides `OperatorHttpPolicy` for origin checks and failure translation.

`/operator/http` exports the server's helpers for that contract: `reloadRefusal`, the decoding of write and call requests for the supervisor and MCP, and the conversation projections.

The generated client takes `Operator.detail`'s `ColdTranscriptRequest`, `TailTranscriptRequest`, and `EarlierTranscriptRequest`, encodes their exclusive query parameters, and decodes with the shared schemas. A failure decodes as the API error class of its code (`@usine/api/errors`); the wire response is `{ code, data, message }`. Successful actions return `{ ok: true }`; clients follow progress through the read endpoints.

## Plugins

`admitPlugins(plugins, provided)` (`src/plugins/registry.ts`) checks each plugin that the server's loader imports, before any plugin's layer is built, against the host services named in `provided` and the plugins admitted before it. It returns the plugins it admits and those it refuses, with the reason, so that the loader fails one plugin instead of stopping. It refuses two plugins with the same name; a name that is one of `coreNamespaces` of `@usine/api/messages`, such as `usine` or `run`; a `uses` entry that `provided` doesn't name; a stream or message code that doesn't start with `<plugin>.`, except the `schedule` plugin's `schedule` stream; two descriptors with the same name; `check` in a descriptor's loop keys without `pullRequest`; a settings schema that declares a core trigger key; two catalog entries with the same code, or one that `checkEntry` refuses; an operation whose name doesn't start with `<plugin>.`, declared twice, whose scope is `target`, or whose label isn't in the plugin's catalog; a webhook verified with a secret that the plugin doesn't declare; a settings schema that declares `package` or `secrets`, the core's keys of a plugin's entry; and a manifest that `manifestJson` can't encode. `PluginRegistry.loaded` provides the registry of the plugins that `LoadedPlugins` holds as loaded, with the `StreamCatalog` of their streams and the `PluginCatalog` (`@usine/config/plugin`) of their settings and secrets, in which the bundled plugins take no `package`. `pluginRegistryLayer(hostServices)` and `configurationPluginRegistry` (`/runtime`) build on it, and `hostServicePackages` names the package of each optional host service, `@usine/github` for `github`, which the loader checks. The supervisor builds a plugin's layer, and runs its settings check, with its host services, the optional services its manifest lists, and the Effect runtime's references (clock, scheduler, logging and tracing) only, so a plugin reaches no service of the core.

`HostServices` lists the optional host services that the server lends by name: `github`, `PluginGitHub` from `github-client/`, which `pluginRegistryLayer` lends in the runtime, and only by name and facts in `configurationPluginRegistry`, which checks configurations and runs no plugin. `PluginGitHub` wraps the core's GitHub services, limited to the registered repositories: each request moves `GitHubBackoff` on a rate limit, asks `GitHubAccess` for a check when GitHub refuses it with 401, 403 or 404, and updates `GitHubTokenRecord`, from which the overview builds the GitHub token entry. Its facts, `GitHubFacts`, are the identity kind of the configuration being checked. An entry can carry the service's facts, which it computes from a configuration for the settings checks of the plugins that list it. `pluginEntry(config, name)` (`/plugins/host`) returns a plugin's entry under `plugins` as a `ConfiguredPlugin`, with its encoded settings and the variable of each secret. `PluginSettingsSource.configured` gives each plugin its entry in the current configuration, and the entry's changes; a plugin without an entry gets its defaults and no secret. `secretValues` (`/plugins/host`) reads the value of each mapped variable from the environment over the instance's `.env`, and leaves out a variable that is unset or empty.

`PluginSupervisor.run` runs each plugin in its own fiber. It decodes the plugin's settings and runs its settings check through `PluginSettingsChecks`. Each problem that the check returns is a failure with the key `settings:<path>`, and the plugin isn't started until its settings change; a check without a result is reported and doesn't keep the plugin from starting. The supervisor then builds its layer in its own scope with the host services (`PluginSettings`, `PluginSecrets` with the values of the secrets that its entry maps, `PluginHttp` limited to the plugin's egress, `PluginCursors` under `plugin:<name>:`, and `PluginFailures`) and the optional services the plugin lists, and runs its source's `run`. A layer that needs an optional service the plugin doesn't list fails with a `usine.plugin_service_undeclared` failure that names the service, and the plugin isn't started. So is a plugin whose source doesn't serve a declared stream, or lacks `current` for an item stream or `labels` for a stream with labels, and one whose `Operations` lack a handler for a declared operation or hold one for an undeclared operation (`usine.plugin_refused`). A layer that fails to build, and a `run` that fails or dies, are a `usine.plugin_failed` failure; the supervisor starts the plugin again after one second, doubling up to five minutes, and back to one second after five minutes of running. The other plugins keep running, and a plugin that isn't running keeps its streams in the catalog. A change of a plugin's entry, its settings or its secrets, restarts that plugin at once, and only that plugin.

When a plugin's layer provides a `Preflight` (`@usine/plugin/preflight`), the supervisor runs it through `PluginPreflights` (`src/plugins/preflight/preflight.ts`) before it runs the source, for at most 60 seconds. `Passed` starts the plugin; `Degraded` starts it and reports `usine.plugin_preflight_degraded` with the findings, each rendered from the plugin's catalog; `Failed`, or a preflight that dies or doesn't answer, leaves the plugin stopped with `usine.plugin_preflight_failed`, and the supervisor runs it again after the same backoff, or at once when the plugin's entry changes. `PluginPreflights.last` returns a plugin's last result, and `PluginSupervisor.preflight(name)` runs a running plugin's preflight now, or ends the wait of a stopped one.

`LoadedPlugins` holds, for each plugin, how the loader ended: `Loaded`, with the contract level that the plugin was written for and the adapter that serves it, if any; `Refused`, before any of its code ran; or `Failed`, at or after its import, with its manifest when it has one. Each has a `PluginOrigin`: the plugin's name, whether it is bundled, and its package and version. `reportLoads`, which the runtime runs at startup, reports each plugin that isn't loaded as `usine.plugin_not_loaded`, with the reason, and each plugin that runs through an adapter as the warning `usine.plugin_through_adapter`. `pluginAdapters` (`/plugins/adapters`) are the `PluginAdapter`s that ship in the server, each of which presents a plugin of the previous contract major as a current one; the list is empty until contract 2.0.0.

`TriggerSources` calls the running sources' handlers: `refresh` and `refreshStream` (by the plugin that declares a stream), which also record the time in `SourceStatus`, and `current` and `labels`, each within five seconds, and `delivered`, within two seconds; `handlers` gives the intake a source's `labels` and `approval`, whose exit is captured. A handler that times out, fails, or dies is a `usine.plugin_handler_failed` failure, and the caller gets a `SourceHandlerError`.

`PluginFailures.replace(reports)` builds each report's title and sentence from the plugin's catalog with `renderMessage` and stores them in `SourceFailures`. It refuses the whole call with a `PluginError` when a code isn't in the catalog, its entry has no title, its data doesn't decode, or a repair names an operation that the plugin doesn't declare or parameters that the operation's schema doesn't decode. `SourceFailures` keeps, per plugin, the list the plugin replaces and the failures the core reports about it: the supervisor's, and the intake's evaluation failures. The core's codes render from their entries in the catalog of `@usine/api/messages`, which `src/plugins/core-messages.ts` names.

`PluginSettingsChecks.run(plugin, candidate)` runs a plugin's `checkSettings` on a candidate's settings and secrets, with `PluginHttp` and the facts of the host services that the plugin lists, for at most 10 seconds. It returns `Checked` with each problem's title and sentence, or `Unchecked` with the reason `timeout`, `failed`, or `invalid` (a code outside the catalog, settings that don't decode, or the facts of an unlisted service), which is a `plugin.settings_check_failed` failure of the plugin until a later check has a result.

`pluginCheckedStore` (`/plugins/save-checks`) wraps `ConfigurationStore` so that each commit, a save or an import, first runs the settings checks of the loaded plugins whose entry, or whose host service facts, such as `github.identity` for `github`, differ between the stored configuration and the candidate, all at once. A problem refuses the commit with `ConfigurationInvalid` at `plugin:<name>` and the problem's path, with its code and data. A check without a result refuses only a commit that adds or changes that plugin's entry, with `plugin.settings_check_failed` at the entry. A commit that removes an entry runs no check.

`PluginOperations` holds the loaded plugins' operations and the core's, which `operator/core-operations` registers under `usine` with `register`: one per action that the server picks for a person as a button, each calling the `Operator` member of its typed endpoint after the same `authorizeWrite` check, and refusing with the code that the endpoint answers. `call(name, parameters, repository, caller)` decodes the parameters, then checks the caller's right on the operation's scope with `requirePermission` before any plugin code runs (on the instance, or on the project of a registered repository; a `target` operation of the core authorizes itself), and runs the handler for at most 30 seconds, one call with the same operation, parameters, and repository at a time. It fails with `AccessDenied`, or with `OperationCallRefused` and the code `operation.unknown`, `operation.parameters_invalid` (also for a missing, unexpected, or unregistered repository), `operation.in_progress`, `plugin.not_running`, a refusal of the plugin's catalog, or `plugin.operation_failed` for a handler that timed out, failed, died, or answered a code outside its catalog, which is also a failure of the plugin. `descriptors` lists the plugins' operations and then the core's, and `loaded` the plugins' with the plain text of each label (`loadedOperations` gives them by name). `resolve(name, parameters, repository)` checks a call of a plugin's operation as `call` does, without a caller or a run, and returns the scope of its permission, which the supervisor's permission request names. The server's `POST /api/operations/:operation` calls it. A plugin's `Operation` repair of a `SourceFailure` need becomes an `OperationAction` with the descriptor's label and `confirm` and the failure's repository; `personalOverview` sets its `can` for each reader. The core's `operation.completed` carries the operation's `label`. `operator/core-operations/actions.ts` builds the buttons of the core's operations: those of a need's notice, and a stalled item's `action`.

`verifySignature(declaration, headers, body, secret)` (`/plugins/webhook`) verifies a delivery's signature over its raw bytes: an HMAC-SHA256 with Web Crypto, or a bearer token compared by SHA-256 digest in constant time. The server's `POST /webhooks/<plugin>` route calls it before `TriggerSources.delivered`.

The `github` plugin's source runs the poll and webhook delivery reading below, and its `delivered` handler reads `x-github-event` and `repository.full_name` from a delivery and queues a re-read of a registered repository; its poll and label failures are `github.poll_failed` and `github.label_not_created`, with a `Refusal` cause when GitHub refused the request. The source uses only the plugin contract and the `github` host service, which it lists in `uses`: it reads its loops, repositories and declared labels from its subscriptions and hands items to its intake. The overview and the configuration view read the labels it couldn't create from its `github.label_not_created` failures. Its settings check returns one problem at `webhooks.mode` when a personal identity sets webhooks other than `off`. The supervisor starts a running plugin again at once when its entry under `plugins` changes. The `schedule` plugin is `@usine/plugin-schedule`, which the composition root (`src/runtime.ts`) registers like any other plugin.

`openSourceContext` (`src/plugins/source/context.ts`) builds what the supervisor gives a source: its subscriptions, read from the current instance and its unpaused loops, its intake, and `changed`, which completes when the instance is loaded again after the last read. `SourceFailures.reported` names the plugins that replaced their failures at least once, and the plugins that the supervisor refused; the overview prunes dismissed entries only after every registered plugin that declares streams, attached or not, and `usine` while the CI reconcile runs, has reported.

## Polling triggers

Queued trigger matches keep their rendered task and take the current loop’s item access mode. The desk names the blocking run and loop when an event waits for another loop on its item.

After a trigger matches, `resolveWorkRepository` checks the loop's repository against its project and selector. The source repository supplies `repo` for `if`. The work repository supplies it for the task, approval, and priority, and `gitHubCodeHostLayer` supplies the checkout URL and credentials. Only the original repository keeps the observed revision. A different repository starts at `HEAD`.

`PollingTriggers.poll(context)` runs one cycle over the source's `SourceContext`. `PollingTriggers.run(context)` repeats them every `poll_interval` of the plugin's settings, longer under rate-limit pressure, reading the subscriptions before each cycle and hint. `context.changed` starts the next cycle at once, or when GitHub asked, if later. Repo failures are isolated and reported on the cycle.

`PollingTriggers` is the `github` plugin's source, in `packages/plugin-github/src/polling/polling.ts`, which the package doesn't export: the core's tests drive it through the plugin's layer. It delegates cycle settlement to `poll-all.ts`, which applies the streak rule of `@usine/github/failure-streaks`, and replaces the plugin's failures after each cycle. The core's CI fiber reconciles CI apart from it.

`PollingTriggers.hint(repository, item)` queues a bounded, coalesced self-write nudge, serialized with cycles through the same projection and dedup path. A Board move or a merge asks for it with `TriggerSources.refreshStream`, which the source's `refresh` turns into a hint. Hints leave REST cursors, the poll cadence, and the last full cycle's findings unchanged, and polling repairs dropped or failed ones. GitHub backoff, the instance's one deadline in `GitHubBackoff` that a rate-limited plugin request, merge, Board move or CI read moves, delays hints too. The write's own outcome still reaches its caller.

Each cycle first refreshes every repo's label catalog, which supplies lane colors, and creates labels declared in `usine.yaml` that are missing. It keeps the catalog that its ETag stands for in the repository's cursor; a cursor without one refetches the catalog. It never touches existing labels, and logs color or description drift. Creation failures become the plugin's failures, and the cycle continues.

It then gets changed items from `PluginGitHub.polling`, fetches one snapshot each, updates the projection, and evaluates each stream-matching loop's CEL `if:`. A match renders every `{{ CEL expression }}` in the loop body, resolves the agent, and stores that immutable context with the event, whose identity covers the loop, canonical repo, item number, and timestamp-free content hash. An unmatch revokes the loop's pending or approval-waiting work on the item. Repos without matching loops are still polled for the board.

The first cycle after startup checks every stored open issue with `GitHubPolling.checkOpenIssues`, even when the REST change feed returns 304. A successful check starts a 10-minute cooldown per repo. For each issue that GitHub has closed or updated since the stored snapshot, the cycle fetches the latest snapshot, updates the board and evaluates the loops. A GitHub server error during that fetch leaves the issue in the cursor for the next cycle. Missing issues are marked gone, leaving the open lanes, and their pending or approval-waiting work is revoked. A failed check is logged and retried on the next poll cycle, respecting GitHub's backoff. GitHub request failures appear in Needs attention after three consecutive failed cycles and clear after recovery.

A pull request's mergeability changes when its base branch moves, without a change that detection lists. The cursor keeps each open pull request with its base branch, `mergeable`, and whether checks are unsettled, plus the head of each base branch. Each cycle reads every base head with `GitHubPolling.baseRefHead`, and fetches an open pull request again when its base head moved or can't be read, or while its `mergeable` is `UNKNOWN`. The first read of a head counts as moved.

Polling also fetches an open pull request on every cycle while its check rollup is `PENDING` or `EXPECTED`, or while the rollup is absent and `mergeStateStatus` is `BLOCKED`. An absent rollup on a blocked pull request conservatively means checks are expected, including when reviews also block merging. A terminal rollup stops these retries; an absent rollup with another merge state does not cause them. Each retry costs one snapshot request, uses the existing projection and loop evaluation path, and respects GitHub backoff. Older cursors refresh open pull requests once to learn their check state. A later check rerun on a settled pull request still needs an item update or base movement to trigger a fetch.

An `if:` or prompt that fails on an item affects only that loop and item, and the cursor advances. The cursor records the failing item, so each cycle reports it until the loop evaluates, logging the error once per loop, item, and content hash. The first cycle after a restart or instance change fetches failing items again, so a fix applies without waiting for a change.

Set `webhooks.mode: deliveries` in the `github` plugin's entry (`usine config edit plugin github`) to check the App's delivery summaries about every 10 seconds. The `github` plugin's source uses `PluginGitHub.app` and its `PluginCursors` for it, and logs a warning instead with a personal identity. It ignores `ping` and repositories outside the registry, coalesces repository hints, and persists the newest delivery ID as a decimal string, preserving all 64-bit digits. The cursor store logs and resets older numeric cursors on the first read; this repeats delivery hints once while normal polling and event deduplication continue. Each read processes up to 1,000 summaries; older hints beyond that limit are dropped. API failures and rate limits delay this source without stopping normal polling.

`PollingTriggers.hint(repository)` requests early change detection for one repository; passing an item requests its snapshot instead. Both use the dropping queue of 128 and the existing projection, loop evaluation, and event ledger. Repository hints advance the repository cursor through normal change detection; item hints leave it unchanged. Neither moves the configured backstop cadence. `lastHint` reports the most recent hint received in this process, including hints coalesced or dropped by the queue.

Cursors live in the plugin's `PluginCursors`, under `plugin:github:poll:<repository>` and `plugin:github:deliveries` in the engine's `CursorStore`. A cursor's watches are each loop's name and trigger key. When a loop starts watching a repo or its trigger changes, the source drops that repo's cursor and polls cold; the event ledger absorbs repeats. A cursor whose watches an earlier version wrote is kept when they name the same loops, and rewritten.

Before a queued event's run opens, the orchestrator re-checks its trigger against the item's GitHub state, with a five-second limit. A failed or timed-out check logs a warning and returns `Undetermined`. A trigger match then opens with its saved settings and the loaded definition of its loop's agent, and later polling can revoke the run. A CI fix stays queued until a later reconciliation can read its pull request, because a reset can replay a fix whose head has moved on. If GitHub no longer has the item, the engine revokes its queued events and marks it gone.

PR-triggered attempts check out the immutable `headRefOid` saved in their event payload; a later push is a new event. Issue and schedule attempts use the default branch.

`PollingTriggers.layer` needs the plugin's `PluginGitHub`, `PluginCursors`, `PluginFailures` and `PluginSettings`. The `github` plugin's layer builds it.

Call `poll` if another scheduler owns timing; `run` is the built-in endless loop.

With `webhooks.mode: endpoint`, the `github` plugin sets the App's webhook URL and reports `github.webhook_silent` after ten minutes without a verified delivery, itself; see `@usine/plugin-github`.

## Instance reload

`CurrentInstance` (`/current-instance`) is the running instance snapshot. `CurrentInstance.layer(directory, initial, revisionNumber)` starts from the stored configuration and needs `ConfigurationStore` and `ConfigParser`. Polling, schedules, queued-event re-checks, App project discovery, attempt settings, and the operator backend read `get` when they act.

The layer follows committed revisions. `reload` re-reads the store and replaces the running snapshot. It returns an `InstanceReload` that names the loops, agents, labels, repos, and workers added, removed, or changed, and the files left out. An unreadable configuration store fails with `FactoryConfigError`, and a changed `tracing` block with `RestartRequiredError`, whose `fields` and message name the change; both keep the running snapshot. `changes` streams the snapshot, then each one an accepted reload installs. The plugin supervisor follows this stream and restarts a plugin whose entry changes; the `github` plugin's delivery reading keeps its stored cursor. A reload refuses, with `RestartRequiredError`, a plugin entry that names a package and is added or removed, or whose `package` changes, because the server loads plugin packages at startup. Tracing requires a restart because existing runtime fibers retain the process-wide tracer context, and the exporter flushes after runtime shutdown.

`registerWorkers(workers)` passes each later reload to the workers first. They refuse a `workers` change they can't apply (`RestartRequiredError`), preflight added workers, slots, and brains, refuse a failed preflight (`ReloadPreflightError`), list the models of a `decision` model's provider that no earlier preflight listed, which never refuses the reload, and apply the new `workers` block after the snapshot is replaced. Each step of a save or reload runs in a `CurrentInstance.step` span and logs `Configuration step finished` with its `step`, `durationMillis`, and `outcome`. `timedStep(step, effect)` runs any effect as such a step, so a host times its own configuration work, such as the first import, in the same way. The worker preflight of a save or reload, and of a worker whose connection a revision changes, passes the `defer` image mode, so it pulls no attempt image. When a report names a `missingImage`, the scheduler keeps the worker out of scheduling once the revision applies, and runs a `pull` preflight outside the save, which a later save that checks or removes the worker interrupts; a failed one retries like any failed preflight. A save doesn't wait for that preflight or for a retried preflight, but it waits for a startup or on-demand preflight that runs at the same time. `writes` lists each save that `commit` runs, with the `save` ID its client gave, the revision it expects, and its step. A save interrupted before its `store` step logs `Configuration save interrupted by the client; nothing was saved` at Info level with the step and stores nothing; the `store` and `apply` steps are uninterruptible. `stepExecutorLayer` registers itself; until then, as in setup mode, a reload refuses any `workers` change and preflights nothing. A run keeps the agent and task it opened with.

## Worker scheduling

`stepExecutorLayer(config, brains, options)` (`/scheduler`, platform-free) requires `ExpressionEngine` alongside the executor, GitHub app, and current instance. It also provides the engine's `CredentialHolders` from the declared workers of the latest accepted revision: the gateway, by its `destination`, when the worker's `gateway.llm_providers` lists the provider of the attempt's model, and the worker otherwise. Workers behind one gateway therefore share the capacity group of a model whose credential the gateway holds, and each has its own group for any other model. It checks every worker against the roster and gives passing workers `max_concurrent_attempts` slots. Free slots go to reattached attempts first, then waiting runs by evaluated priority (higher first, default zero), lane rank (later first), and event arrival. The scheduler evaluates integer CEL priorities over the saved event snapshot when reserving a slot; failures log a warning and use zero. Wait and lease logs include the evaluated priority, and leases report how many earlier events they passed. Overview uses the same captured priority. Loop checks validate expression types, and previews show evaluated priorities and per-item failures.

The layer starts one check per worker in the background and is built without waiting for them, so the server also starts when every worker is unreachable. Each check ends within 60 seconds; after that, it fails with `The check didn't answer within 60 seconds.` A worker takes attempts, and its earlier attempts resume, as soon as its own check passes. `WorkerStatus.startupFailures` completes when every check has ended, with the workers that failed; `usine up` prints them. The layer provides the checks to the engine as `WorkerStartupChecks`. A worker whose check ran out of time keeps the slots, checkouts, and machines of its earlier attempts until it answers a later check, and a reattachment waits for that answer within the attempt's reattachment limit.

A worker that fails startup preflight takes no new attempts. Needs attention shows the failed worker and its preflight message with a link to its configuration. Runs waiting for that worker remain queued. Preflight retries after 1, 2, 5, and 10 minutes, then every 10 minutes. A passing retry restores scheduling and clears the entry. If a retry passes while a configuration save checks workers, scheduling resumes after those checks finish. A reload that changes its slot count checks it immediately; a refused revision keeps the running configuration and scheduling availability. Removing the worker stops its retries.

`WorkerStatus.runPreflight(worker)` checks one idle worker against the running roster. It refuses with `WorkerPreflightRejectedError` if an attempt or preflight already uses that worker, and reserves the worker against new attempts until the check ends. `checking` lists queued and running preflights. The result replaces the stored checks and updates scheduling availability; failed checks use the same retry policy as startup failures. `POST /api/workers/:worker/preflight` returns those checks as `WorkerPreflightView`, including remediation messages, or a typed 409 refusal. Configuration, overview, and desk reads use the updated state.

A worker with `paused: true` keeps its slots and preflight but takes no new attempt: its free slots go only to a reservation that names it, and every other run goes to the next unpaused worker. A run that waits while no worker takes new attempts logs a warning that lists the paused workers. The configuration view and the desk report `paused` for each worker, and Needs attention shows a `WorkerPausedNeed` for each paused worker, which supports dismissal and undo.

A reservation naming a worker, as a reattaching run's does, takes only that worker's slot, before unnamed ones; it waits while that worker is full, and later runs can take other workers. For an undeclared worker, it logs a warning and waits for a reload that declares it. `occupy` takes a slot at once for an attempt already running, as at engine startup, even with none free, logging a warning; the worker then takes no new attempt until enough end, and each extra slot retires with its attempt. An unknown worker gets no slot, with a warning.

With `options.machines` (`WorkerMachines`, which the SSH composition passes), the scheduler leases a slot before the engine persists the attempt. `execute` then creates the machine with that attempt's ID in its initial labels. A failed creation retries within the same attempt, keeping its slot, and pauses further creation on that worker for `provisioner.timings.creation_backoff_min` seconds, doubling up to `creation_backoff_max` (30 and 600 by default). It does not consume an engine retry. Other workers continue. Cancellation interrupts creation and deletes the machine; releasing the lease frees the slot. A reattachment adopts its existing machine, and `occupy` uses that machine too. Before it prepares a reattached attempt, `execute` retries a failed read of the commit author with `retryReattachment` from `@usine/executor`, unless GitHub refuses it. The read and the preparation share the limit that the attempt started with (`settings.max_reattach_minutes`, none by default), counted from the start of `execute`. `WorkerStatus.reconnecting` lists the runs whose last try failed, with the error; `RunView.reconnecting` shows it as a sentence on boards, task pages, run details, and the overview. `StepExecutor.sweep` runs the executor cleanup, then the machine sweep.

A provider quota refusal creates a worker entry in Needs attention with the provider message and recovery steps. `WorkerStatus.provisioning` retains the quota message through backoff and transient failures until machine creation succeeds. Its `waitingRuns` identifies leases without a machine; these runs expose `RunView.machineWait` on boards, task pages, run details, and the overview. A run that already has a machine keeps running without that waiting reason. Dismissal hides the attention entry while preserving the waiting reason.

`StepExecutor.discard` runs `options.discard`, or does nothing without it. The local, SSH, Cloudflare, and exe.dev compositions pass the `discard` of `sshWorkerRecordsFor` on `.usine/ssh-workers` in the instance directory, where the SSH executor records each long-lived SSH worker's machine (`withSshWorkerDiscard`). So **Discard leftovers** removes the discarded attempts' Codex homes from an SSH worker that `usine.yaml` no longer declares, even after it replaced the SSH workers with workers of another kind.

The layer registers with `CurrentInstance`, so a reload changes workers without touching running attempts:

- A worker with the same name, kind, and settings and a higher `max_concurrent_attempts` is preflighted with the new count and every rostered brain, and its new slots take waiting runs at once. With a lower count, it takes new attempts only while it runs fewer than the new count, and each extra slot retires with its attempt.
- A worker whose only changes are `paused` and `max_concurrent_attempts` keeps its settings. A change to `paused` alone applies at once, without a preflight: a paused worker's running attempts finish, and a resumed worker's free slots take waiting runs. The scheduler logs each pause and resume.
- A new worker of the executor's kind is preflighted with every brain and takes attempts once it passes. With `options.workers`, as the SSH composition sets, it joins the executor before preflight and leaves if the reload is refused.
- A removed worker takes no new attempt and stays in `StepExecutor.workers` until its last attempt ends; only then can its leftovers be discarded. Until then, its `UnconfiguredWorkerNeed` counts its running attempts as `running`, and `Operator.discardLeftovers` fails with `LeftoversDiscardRejectedError`. With `options.workers`, it then leaves the executor too.
- An existing SSH or Cloudflare worker's connection changes after the revision is accepted, then runs preflight. A failed check blocks new attempts on that worker and retries automatically. Open and retained attempts use their original machine, connection, container settings, and client. Switching to fixed SSH cancels provisioning timers and retries.
- A changed kind, a renamed worker, or a worker the executor can't run fails the reload with `RestartRequiredError` naming the field, such as `workers.build-1.kind`.

Other workers are preflighted with the brains the reload adds; any failed preflight refuses the reload. Resizes, additions, removals, and retired slots are logged with counts. Attempts read `max_children` and the runaway ceilings from `CurrentInstance` at start, so reloads apply to the next attempt. The layer rejects worker kinds its executor can't run. Capability failures during preparation become non-retryable `AgentFailure` outcomes, like missing model credentials.

The layer also provides `WorkerStatus` (`/worker-status`): each worker's slots and how many are taken, the waiting runs in lease order, and the last preflight of each worker's own prerequisites and of each harness, with time and result: passed, failed, for an SSH worker without Docker, degraded, or, for a provisioned worker's harnesses before its next due machine check and an SSH worker's before the preflight that pulls its missing attempt image, deferred. With them, it keeps the limits of each attempt container and the preflight findings, such as a kernel log that the SSH user can't read, from the last passed preflight that checked the worker's machine, which a provisioned worker's next due machine check reports; a preflight without a machine keeps them. It also keeps why each worker's gateway needs an upgrade, from the last passed preflight, which the overview shows as a `WorkerGatewayNeed` for each declared worker. It also lists the provisioned workers' machines in flight and each provisioned worker's last failed creation with its next try. It records the startup preflight, retries, and every reload's, refused ones included. `unavailable` lists the workers excluded after startup or on-demand preflight, or until a preflight pulls their missing attempt image, with their latest retry messages; a successful check in a refused revision does not clear this list. The local, SSH, and exe.dev compositions pass it on; `WorkerStatus.idle` stands in where no worker runs attempts.

The SSH and Cloudflare compositions persist each attempt's worker configuration under `.usine/attempt-connections/` before resource allocation. The records contain credential variable names, not resolved secrets, and preserve the original connection while an attempt can need recovery. SSH records are removed after resource cleanup succeeds; recovering a finished attempt without a checkout creates no record. Cloudflare records remain available for sandbox recovery. Include them in backups and retain referenced variables and SSH keys until recovery finishes. Unreadable records fail recovery without using the replacement connection. Attempts from versions without these records must be recovered under their original worker settings before a connection change.

## Compositions

`/local` composes the scheduler with the Node local executor and the engine's local SQLite adapter. It needs a caller-owned `CodeHost`. The `gitHubCodeHostLayer` uses `GitHubIdentity.repositoryToken` from `@usine/github/identity` and limits personal identities to local workers. Other providers can mint one repository credential per attempt.

```ts
import { layer as localLayer } from "@usine/orchestrator/local"

const EngineLive = localLayer(instanceDirectory, config, brains, {
  repositoryUrl: (repository) => `https://github.com/${repository}.git`,
})
```

Provide `CodeHost` and `CurrentInstance` to `EngineLive`, then request `RunEngine`. Repos are cached under `<instance>/.usine/workers/<worker>/repos`; worktrees are removed after completion or cancel.

All three compositions run each attempt's coordinator in the orchestrator (`@usine/durable`). `layer` needs the `AttemptRuntime` and the `Harnesses` registry shared by child sessions and worker preflight, and builds the runtime before the engine, so a restart reattaches live attempts from their attempt journals. Stored v3–v6 transcripts stay readable.

Attempt environments include the [executor's harness traffic settings](../executor/README.md), which disable Claude account connectors and nonessential traffic on every worker kind.

`runtimeLayer(instanceDirectory, instanceId, github)` (`/runtime`) composes the whole application, adding the plugin registry and supervisor with the plugins that `LoadedPlugins` holds as loaded, bundled and declared, reporting those that aren't with `reportLoads`, CEL parsing, `Orchestrator`, and `Operator`. It uses the SSH composition if every worker is `ssh`, the Cloudflare composition if every worker is `cloudflare`, otherwise the local one, which refuses other kinds at startup. One `Harnesses` registry serves both the attempt runtime and the worker composition, with one `HostLoginLock` shared by Claude preflight and child startup. Preflight requirements come from the instance's agents at build time. `github` is a `RuntimeGitHub`: the `GitHubIdentity` layer, and the `GitHubApp` with its ID when the identity is the App. `appRuntimeGitHub(app, id)` builds it for the App, whose layer is `gitHubAppLayer(credentials)`; `personalGitHubLayer(formerApps)` is a personal identity from the operator's token instead. Webhook delivery hints read the App, and the SSH and Cloudflare compositions label their machines with its ID and fail with `GitHubAppRequiredError` without one. It needs `CurrentInstance`, which the host loads, `LoadedPlugins`, and `SourceFailures`, which the configuration's save checks share. Before it builds anything else, it installs the process-wide HTTP dispatcher from `@usine/agents/http-dispatcher`, so the runtime's `fetch` requests, such as GitHub's, use it. The SSH composition's gateway and provisioner requests use `NodeHttpClient`, which doesn't use the dispatcher. `operatorObservationLayer(instanceDirectory)` is the read-only Node composition for setup and maintenance: it provides `OperatorObservation` and `OperatorConfiguration` from durable runs and loop state, with no plugin running (`idleTriggersLayer`) and no worker running attempts. It needs `CurrentInstance`.

`/ssh` composes the scheduler with the SSH executor, and also needs a `CodeHost` for the token each attempt writes on its machine or attaches to its gateway. `sshWorkersOf(config)` returns the declared SSH workers; `sshWorkerAddressesOf(config)` turns them into executor addresses, with their `container` settings, reading each gateway's admin token from its `admin_token_env` variable, and fails with a `gateway` capability error naming an unset one. The SSH executor uses Node's HTTP client for provider and gateway requests, preserving the `Host: git.<domain>` header when preflight probes a gateway's tailnet address. Admin requests use the executor's forward to each gateway's `destination`. `workerEngineLayer` labels the SSH executor's attempt containers with `github-app-<App ID>` from `GitHubCredentials`, the instance's identity, and with the `InstanceId` that the host passes, which tells apart instances that share the App.

Fixed SSH workers accept `tailnet.gateway_address` with a gateway. The orchestrator resolves these settings without Tailscale OAuth variables and retains them with each attempt's connection for recovery.

`sshStepExecutorLayer(config, brains)` lets a reload resize, add, remove, and update SSH workers through `SshWorkers`. An added worker joins the executor before preflight, and its gateway's token is read then; an unset variable refuses the reload with `ReloadPreflightError` naming it, since a running process doesn't see variables set after it started. A removed worker leaves the executor once its last attempt ends, and its gateway's forward closes if no other worker uses it.

`/cloudflare` composes the scheduler with the Cloudflare executor, with the GitHub App's ID as the instance that owns the sandboxes. `cloudflareWorkersOf(config)` returns the declared Cloudflare workers; `cloudflareWorkerAddressesOf(config)` turns them into executor addresses, reading each worker's Access service token and provider API keys from the variables that it names, and fails with a `credentials` capability error naming an unset one. `cloudflareStepExecutorLayer` resolves these credential references and registers the current client when a revision adds or changes a worker. Added workers run preflight before acceptance. If preflight or persistence refuses the addition of a worker that startup or an accepted revision never added, the worker's client is released, so a corrected revision can add it. Existing attempts retain their original client when a revision replaces the connection or removes the worker. Re-adding it uses the declared connection for new attempts.

```ts
import { InstanceId } from "@usine/core/instance"
import { layer as sshLayer, sshWorkerAddressesOf } from "@usine/orchestrator/ssh"
import { Effect, Layer } from "effect"

const EngineLive = Layer.unwrap(
  Effect.map(sshWorkerAddressesOf(config), (workers) =>
    sshLayer(instanceDirectory, config, brains, {
      workers,
      instance: "github-app-123456",
      instanceId: InstanceId.make("0b4e7f3c-5a2d-4c1e-9f6b-8d7a2e1c3b4f"),
    }),
  ),
)
```

The live SSH test runs one attempt on a real machine, with a scripted parent using the machine's gh and git with the minted token, and preflights Claude Code and Codex there, printing `ready` or why a login is missing. It runs only if `USINE_SSH_INTEGRATION_DESTINATION` is set, and needs an instance directory whose App installation covers the repo:

```sh
export USINE_SSH_INTEGRATION_DESTINATION=usine@203.0.113.7
export USINE_SSH_INTEGRATION_IDENTITY_FILE=~/.ssh/usine_worker   # optional
export USINE_SSH_INTEGRATION_KNOWN_HOSTS=/path/to/known_hosts    # optional
export USINE_SSH_INTEGRATION_ROOT=/home/usine/.usine             # the default
export USINE_SSH_INTEGRATION_REPO=owner/repo
export USINE_GITHUB_INTEGRATION_INSTANCE_DIRECTORY=/path/to/instance
pnpm --filter @usine/orchestrator test:ssh
```

The same file tests a worker behind a gateway (`infra/hetzner/gateway`). The scripted child fetches through the gateway, calls `gh api`, pushes and deletes a `usine-gateway-test/<uuid>` branch through a `https://github.com/` URL, reaches the npm registry through the forward proxy, and looks for GitHub tokens on the machine; the test then checks that the gateway has no attachment for the worker. The repo must accept the App's pushes. It runs only if `USINE_GATEWAY_INTEGRATION_DESTINATION` is set. Besides the executor's own forward, the post-attempt check opens one on local port 17070:

```sh
export USINE_GATEWAY_INTEGRATION_DESTINATION=worker-one                # a Host with ProxyJump through the gateway
export USINE_GATEWAY_INTEGRATION_SSH_CONFIG=/path/to/ssh_config        # optional
export USINE_GATEWAY_INTEGRATION_ROOT=/home/usine/.usine               # the default
export USINE_GATEWAY_INTEGRATION_DOMAIN=gw.internal                    # the default
export USINE_GATEWAY_INTEGRATION_GATEWAY=usine-gateway                 # the default: the Gateway's SSH destination
export USINE_GATEWAY_INTEGRATION_ADMIN_TOKEN=...                       # from /etc/usine-gateway/secrets.env
export USINE_GATEWAY_INTEGRATION_REPO=owner/repo
export USINE_GITHUB_INTEGRATION_INSTANCE_DIRECTORY=/path/to/instance
pnpm --filter @usine/orchestrator test:ssh
```

For exe.dev, `/exe-dev` keeps the engine and SQLite runtime local and runs the worker contract on the named VM:

```ts
import { RepositoryName } from "@usine/core/repository"
import { GitHubIntegration, IntegrationName } from "@usine/executor/exe-dev"
import { layer as exeDevLayer } from "@usine/orchestrator/exe-dev"

const EngineLive = exeDevLayer(instanceDirectory, config, brains, {
  githubIntegrations: [
    new GitHubIntegration({
      repository: RepositoryName.make("acme/widget"),
      name: IntegrationName.make("usine-acme-widget"),
    }),
  ],

})
```

The integration grant is a renewal window, not an attempt bound: it lasts `credentialGrantMinutes` (65 by default), renews at half that while the attempt runs, and retries a failed renewal every minute, whatever `max_attempt_minutes` is. If `max_attempt_minutes` is set, the scheduler bounds every launch at it: a hung parent or dead link is interrupted through the normal cancel and reported as a typed infrastructure failure.

The live exe.dev test needs an existing baked VM and its GitHub integration:

```sh
export USINE_EXE_DEV_INTEGRATION_WORKER=worker-name
export USINE_EXE_DEV_INTEGRATION_REPO=owner/repo
export USINE_EXE_DEV_INTEGRATION_REVISION=main
export USINE_EXE_DEV_INTEGRATION_GITHUB_INTEGRATION=integration-name
pnpm --filter @usine/orchestrator test:exe-dev
```

## Live GitHub tests

The opt-in integration test needs a disposable issue in a repo that the configured App covers. It creates a uniquely named label, applies it to the issue, checks the resulting event and restart deduplication, then deletes the label.

```sh
export USINE_GITHUB_INTEGRATION_INSTANCE_DIRECTORY=/path/to/instance
export USINE_GITHUB_INTEGRATION_REPO=owner/repo
export USINE_GITHUB_INTEGRATION_ISSUE_NUMBER=123
pnpm --filter @usine/orchestrator test:integration
```

The agent contract test starts the local worker with the production attempt runtime. The event-driven coordinator delegates to Claude Code, which reads the issue with `gh` and posts one signed comment as the App bot. Build the workspace, provide working Claude credentials in the worker user's home directory, then run:

```sh
pnpm build
export USINE_GITHUB_INTEGRATION_BOT_LOGIN='your-app[bot]'
export USINE_AGENT_INTEGRATION_CHILD_MODEL=claude-model-id
pnpm --filter @usine/orchestrator test:integration:agent
```

Cleanup removes its kick and result comments.

The operator HTTP contract includes `GET /api/upgrade`, `POST /api/upgrade`, `GET /api/version`, and `GET /api/ready`. Readiness is public and returns HTTP 200 after the server installs runtime routes, and HTTP 503 with `Retry-After` before that. It doesn't wait for worker checks or for the recovery of earlier attempts. The upgrade view reports the channel, running and available versions, progress, and rollback outcome, including its `failureStage` (`install`, `health-check`, or `unknown`). A request selects `idle` or `now`, with an optional exact version. The server supplies the systemd implementation; the contract remains platform-free.

The Node runtime and worker compositions accept a supplied `RunDatabase` layer. The server shares it with the configuration store, and stored agent revisions pass the same worker preflight as explicit reloads. A restart-required revision remains in the store while the running snapshot stays unchanged; restart applies it.

## Dismiss attention entries

`Operator.dismissNeed(key)` and `Operator.undoDismissNeed(key)` record or remove an acknowledgement for the entry ID and revision returned by `attentionKey(need)`. The HTTP endpoints are `POST /api/attention/dismiss` and `POST /api/attention/undo`, each with `{ "id": "...", "revision": "..." }`.

For a running attempt, the overview checks the latest background work for each session with a waiting answer. After 15 minutes, `BackgroundWaitNeed` lists the remaining work. The threshold refreshes attention and leaves the session running.

The overview returns visible entries in `needsYou` and matching acknowledged entries in `dismissedNeeds`. Project status and task and board attention badges use the visible list. A change to the entry's content makes it visible again, except for pool usage updates within a threshold band; a later failed attempt has its own entry identity. Dismissal preserves approval gates, unresolved failures, and cycle-budget asks.

After polling and schedule triggers each report their first cycle, and the CI reconcile its first reconcile, the overview prunes acknowledgements on refresh for entries it no longer reports or whose content revision changed. Before both reports arrive, including in setup mode, it retains acknowledgements because an empty source can still be uninitialized. It retains acknowledgements for current dismissed entries. If an entry disappears during a refresh and later returns with the same content, it needs a new dismissal. Each failed schedule tick and each change to an unconfigured worker's attempt counts still produces a new revision.

For Boat workers behind a gateway, the SSH adapter resolves `provisioner.tailnet.client_id_env` and `client_secret_env` into redacted OAuth credentials. Missing variables produce a gateway capability error before an attempt starts.

`PoolLimitNeed` warns about each primary or secondary window at 80% or more whose reset time is in the future. It includes the pool and its label, recorded login when available, percentage, and reset time. Every overview read checks the latest stored snapshot per pool, even when its board projection is cached. A newer report below 80%, a missing window or reset time, or reaching the reset clears the warning. Dismiss and Undo use the existing attention acknowledgements. The revision identifies the pool, primary or secondary window, reset time, and usage band: 80%, 90%, 95%, or 100%. Usage updates within a band preserve the dismissal and display the current percentage. Crossing into another band or changing the reset time makes the warning visible again. Pool warnings affect the overview attention count and leave project badges and scheduling unchanged.

Needs attention includes `UnresponsiveWorkerNeed` after three consecutive unanswered worker probes. Each entry lists the affected running attempts and the last answer time. Worker notices refresh even when the board projection is cached, and remain visible beyond the recent transcript page. Recovery or completion removes the affected attempt; a later outage or changed attempt list resurfaces a dismissed entry. Worker preflight runs for every slot-count change on reload, including reductions.

## Configuration revisions API

`ConfigurationEditor` reads revision history and saves entity changes through `CurrentInstance.commit`. The runtime checks restart requirements and worker preflight before committing, then applies the accepted snapshot before the request returns. A refused API write saves no revision. The actor comes from the stored configuration's `operator` value. A quarantined stored loop is an entity: `entity` returns its stored text with the failure that quarantines it in `quarantine`, and a write replaces it as a change of that loop.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/api/configuration/loops/check` | Checks a loop draft without saving. |
| POST | `/api/configuration/loops/preview` | Matches stored items and renders a sample prompt without opening runs. |
| GET | `/api/configuration/capabilities` | Supported harnesses and suggested efforts. |
| GET | `/api/configuration/repositories` | Repository names accessible to the GitHub App installation. |
| GET | `/api/configuration/labels/:repository` | Live repository labels with names, colors, and descriptions. |
| GET | `/api/configuration/revisions` | Newest revision summaries, with optional `project`, `kind`, `identifier`, `before`, and `limit` query parameters. |
| GET | `/api/configuration/revisions/:number` | A revision with each entity's before and after values. |
| GET | `/api/configuration/entities/:kind/:identifier` | The current JSON `value`, export-format `text`, and revision `number`. |
| PUT | `/api/configuration/entities/:kind/:identifier` | Creates or replaces an entity from `value` or `text`. |
| DELETE | `/api/configuration/entities/:kind/:identifier` | Deletes an entity. |
| POST | `/api/configuration/revisions/:number/revert` | Creates a revision that restores the earlier values and worker positions. |

Writes require `expected`, the current revision number, and accept an optional `message`. PUT requires exactly one of `value` and `text`; workers also accept a zero-based `position`. Encode identifiers as URL path segments, including the slash in repository names. For example, `owner/repo` becomes `owner%2Frepo`.

Revision lists default to 50 entries and accept limits from 1 to 100. Pass a response's `nextBefore` as `before` for the next page; `null` means there are no more entries. Before and after values use `null` for an absent entity. Actors and messages are nullable; times are ISO timestamps.

Stale writes return 409 with `expected` and `current`. Invalid configuration returns 422 with a `problems` array containing the entity key, field path when available, and message. Unknown entities, kinds, and revision numbers return 404. A revert returns 409 with the conflicting entity keys if a later revision changed them. Restart and preflight refusals use the reload endpoint's error responses.

The configuration view has each project with its declared labels, and each repository with the declared labels of its project as polling last read them. The web UI uses the revision and entity endpoints for editing and history. The obsolete `POST /api/instance/reload` endpoint is removed; committed revisions apply live.

`check` accepts `{ name, value }` or `{ name, text }`, where `value` uses the loop entity's JSON representation and `text` uses its export format. It returns `{ problems }`; each problem has a field `path` and `message`. CEL problems also include `expression` and, when available, its zero-based `position`.

`preview` accepts `{ name, value, itemKey? }`. It applies the selector, stream, and condition to stored items, excluding items marked gone. The response includes up to 20 `items`, the full match `total`, and a `prompt` with the selected item's key and rendered text. Without `itemKey`, it renders the first match; an explicitly selected item that no longer matches returns 404. Evaluation or rendering failures appear in `failures`, and `repositoriesWithoutItems` identifies repositories with no stored items for that stream. Schedule loops return no polled items. Preview makes no GitHub requests and saves no revision.

`RunView.providerRetry` is non-null while an open run waits for provider capacity: after its own capacity refusal, or for a capacity group at capacity before a refusal of its own. It includes the latest refusal's message, the next attempt number, and its earliest start time, which is the group's next try if that is later. `testedByAnotherRun` is true while another run's attempt tests the group; the run's next attempt then starts after that test, and the earliest start time can be past. A run that the engine doesn't list as waiting counts its own refusals with the credential holders of the declared workers. `ProviderCapacityNeed.group` names the group's credential holder: a worker, or the gateway that holds the credential for the workers behind it. `canRetry` is true while it is set. `ProviderCapacityFailureView` preserves the refusal in attempt history. Attempt statistics count `ProviderRetry` starts as automatic retries.

## Projects

Polling and schedule triggers scope every loop to its project's repositories before applying its selector. Repositories outside projects open no runs. Polling provisions missing project lane labels in each member repository.

Configuration views include project entities. Overview project views include the slug, display name, ordered repository list, and a shared board containing each repository's task cards. Repository-scoped task reads and board moves use the owning project's lanes. The configuration editor accepts project writes and resolves unique short loop names. For a project with one repository, repository-editor lane changes update the project in the same revision.

## Member authentication

HTTP actions use the authenticated member for approvals, retries, interventions, board moves, and configuration revisions. Non-HTTP operations can supply an actor through `ActingMember` from `@usine/core/operator`.

## Git tests

Add `// @module-tag git` to tests that use `makeRemote`, `withLocalEngine`, or another helper that runs Git. CI runs tagged files in the standard suite with Git 2.39. Live integration tests remain separate.

## Test storage

Polling and statistics SQLite fixtures use the shared [SQLite fixture directory helper](../../tooling/test/sqlite.mts). Local-worker tests that exercise Git hooks and executable files use the OS temporary directory.

The CI monitor regression test keeps a persisted CI wait open across six simulated hours. It uses the real SQLite adapter and native tracing, and forces GC to verify that completed response bodies are collectable while statements remain cached.

See [Development](../../README.md#development) for temporary storage selection and worker concurrency.

## Upgrade waits and restarts

Run views expose `upgradeWait` while attempt admission defers them, and the desk reports `WaitingForUpgrade` with the requested version. Worker rows show the same upgrade wait while free slots remain available after cancellation. Overview refreshes these fields independently of persisted run changes. After ten minutes with deferred runs, `UpgradeDrainNeed` appears in Needs attention and supports dismissal and undo.

While a server restarts, `RunView.reconnection` of a running run has the line to show and `active`, which stays true until the engine of the new process resumed the attempt that the earlier one left open. `AttemptView.reattachedLine` has the sentence for an attempt that resumed.

`SupervisorHandover` (`/conversation`) ends the supervisor turns of a stopping server. `finish(limit)` starts no other turn and waits for the running turns and for the actions that members approved. A turn that the stop cut is queued again when the conversations next start, and reads what it already did, so an action that a member approved runs once. However many stops cut it, it runs again, unless a member canceled it: a cancellation is stored as `canceledBy` before the session stops, and the next start then ends the turn.

`checkUpgrade` targets the instance and requires `admin`. A supervisor turn needs permission for each check. The server refreshes the available release without asking the engine to defer attempts.

`GET /api/upgrade` reports the requested target and explains the waiting phase. `DELETE /api/upgrade` cancels a pending request before installation begins.

## HTTP API reference

`OperatorApi` includes OpenAPI titles and descriptions alongside its route schemas. The server combines it with the sign-in contract and publicly serves the generated document at `GET /api/openapi.json`. The [operator HTTP API reference](https://docs.usine.dev/reference/operator-api/) lists paths, parameters, bodies, and responses. The `@usine/api` build writes the document, and the docs build copies it; the [docs README](../../apps/docs/README.md#openapi) lists the commands.

Changes to the `auth` block require a restart, like `tracing`. `CurrentInstance.reload` reports the changed block in `RestartRequiredError` and preserves the running snapshot until restart.

Provisioned SSH workers can reuse machines with `provisioner.reuse`. Worker status includes idle machines, their assignment counts, and creation times. Run statistics include acknowledged machine starts by worker, provider, and UTC day, persisted across restarts in `.usine/known-hosts/machine-starts.json`.

## Access control

The operator API declares minimum route permissions and checks project scope before reading or changing resources. Overview, desk, statistics, configuration, and revision lists filter by request permissions after shared caches. Internal callers are trusted; HTTP adapters must supply authenticated `RequestPermissions`.

Each operation of the operator group that needs `operate` or `admin` has one declaration: its permission, how its input gives its target, such as `run <id>`, and the scope that the permission is checked on, and whether a standing grant can cover its calls. The Operator's write members check their permission through it. `Operator.resolveWrite` gives the same resolution without running the operation, for a supervisor permission request: a target that the caller can't read is `CallTargetNotFoundError`, and a short loop name comes back qualified with its project. `decodeWriteRequest` from `@usine/orchestrator/operator/http` decodes an operation's input from its path parameters and JSON body with the endpoint's schemas.

The configuration editor declares the operations that need `maintain` the same way: `checkLoop` resolves to the draft's loop and its project, and an entity write to the entity, with a short loop name qualified with its project. Its write members check their permission through the declaration. `ConfigurationEditor.resolveWrite` compares a project draft or replacement with the stored project. A change to lanes alone requests `maintain` on the project. Other project writes request `admin`. A role binding write or a revert returns `CallRefusedError`. `decodeCallRequest` decodes the input of any operation that needs more than `read`, and `callParameters` gives the arguments that a stored call keeps. The permission of each declaration is the one that `operatorPermissions` of `@usine/api/permissions` publishes, which a test checks. `isGrantable` is derived from the declarations: a standing grant covers only a call in a project of an operation whose declaration states it grantable, so an operation that no declaration states, such as one that a stored call names after its removal, is never grantable. Operator messages, edits and retries, runs again, configuration writes, and operations outside a project aren't grantable. A standing grant covers a call only when the call is grantable, so a grant stored for an operation that isn't grantable covers nothing. `permitsSomewhere` and `needsMoreThanRead` are the checks that the route policy, the MCP tool list, and the supervisor's gated tools share.

`Permissions.waiting` lists requests in readable conversations that the member's current access permits. `withPermissionRequests` adds these to the reader's overview after filtering. An allowed call that dies records `Failed` and participates in the follow-up. The follow-up receives the stored outcomes through `TurnRequests.outcomes` so it can read details omitted from the prompt.

## CI waits

`CiReconciler` (`src/ci/reconciler.ts`) reconciles persisted CI waits in its own fiber, which `Orchestrator.run` runs beside the plugin supervisor, so CI waits settle while the GitHub plugin is failed or restarting. It reconciles every repository every `settings.ci_poll_interval` seconds, and one repository at once when a source's `signal` or a `TriggerSources.refresh` names it (`SourceStatus.hints`). It waits for `GitHubBackoff` before each reconcile and moves it to the time a rate limit gives. A repository's failed CI reads follow the streak rule of `@usine/github/failure-streaks` with their own streaks: from the third reconcile in a row with a GitHub failure, and for persisted waits whose repositories are no longer configured, the core reports one `usine.ci_reconcile_failed` failure under `usine` with the key `ci:<repository>` and a `Refusal` cause. A refusal asks for a GitHub access check. A reconcile that dies is logged at Error and reported as `usine.ci_reconcile_died` under `usine` with the key `ci`, until a reconcile of every repository completes; the fiber keeps running. `Orchestrator.run` races the supervisor and the CI fiber with `Effect.raceAllFirst`, so it dies when either one dies instead of running on without it.

While a cycle-budget reset that no reconcile has seen is pending, the reconcile first calls `RunEngine.admitCiFixes`. It admits every queue whose newest event is a CI fix, on every loop and repository, including the CI fixes the reset replayed. Then it marks those resets seen with `CycleBudgets.markResetsSeen`, even when the admission failed, and `TriggerIntake.resets` hands the source only seen resets, so a reset is never acknowledged before a reconcile has had its turn. When such a fix no longer matches, the item's next queued event is rechecked, and a trigger match that still holds opens its run. A failed admission logs a warning and leaves the fixes to the periodic reconcile.

Green applies the label changes that the wait recorded when it started and settles the run as `CiPassed`. The log line states how many it applied. When the wait's `loopLabels` isn't `recorded`, because the Run's loop wasn't configured when the attempt ended or an earlier version recorded the wait, green on an open pull request settles as `CiPassedWithoutLabels` after applying the recorded changes: a `MissingLabelsFailure` in Needs attention that names the loop and asks the operator to apply its labels. Statistics count neither the run nor its attempt as failed. Red submits one deduplicated event to the configured fix loop through its cycle budget, with bounded failure diagnostics; the fix inherits the same label changes in `Submission.ciOnGreen`, and the loop whose changes the wait lacked, with the reason, in `Submission.ciInheritedMissingLabels`, so that green CI on the fix also asks for them. An accepted fix closes the source as `HandedOff`; `RunView.handoff` includes its reason, head, fix loop, and fix run ID. Task lists and boards show the continuing fix run. Handoffs are neutral in Needs attention and statistics. An unavailable fix loop, refused event, or exhausted budget leaves the source failed. A changed head cancels the old wait, and a timeout becomes a failed run in Needs attention.

A person decides the outcome of a pull request that is closed or merged before CI passes, so the wait ends at once with no label changes and no fix, and the run isn't an agent failure. A merged pull request settles as `CiPassed` without label changes. A pull request closed without a merge settles as `CiPullRequestClosed`: the run is canceled with the reason `PullRequestClosed`, isn't retried, and counts as canceled in statistics. Reopening it doesn't revive the wait. A merged pull request whose check rollup is already green, such as one merged between two polls, settles as green CI does. The head check runs first, so a closed pull request whose branch moved settles as `CiSuperseded`. The same outcomes apply when the pull request closes between the CI read and the start of a fix.

Before it applies green or starts a fix for red, the monitor reads the latest workflow runs on the head. A run that concluded `failure` or `cancelled` with no failed job, such as a run whose jobs GitHub Actions never created, or whose only failed job failed while other jobs stayed queued, such as a gate job, settles the wait as `CiIncomplete`: an `InfraFailure` in Needs attention that names each run ID and link and the failed job, with no label changes and no fix. Any other failed job or failed commit status on the head starts the fix without waiting for other runs. The monitor matches a failed check run to a lone failure by its Actions run and job IDs, not its name, and reads the failed commit statuses when every failed check run is exempt. A failed job of an earlier attempt of a run that is still going, such as a rerun that hasn't created that job yet, keeps the wait pending. The monitor reads the jobs of each run's latest attempt from `GitHubChecks.workflowRuns` and decides which runs ran only in part. A lone failed job beside queued jobs in a run that hasn't concluded keeps the wait pending, and settles as `CiIncomplete` at the deadline. Before the deadline, any run that hasn't concluded keeps the wait pending, even beside a run that ran only in part and even when the check rollup is already green or red, so a later failure in that run still reaches the fix loop. Before the deadline, `CiIncomplete` also waits while `GitHubChecks.unfinishedChecks` reports a check outside the concluded runs, such as a commit status or another app's check, for the same reason.

At the deadline, `CiIncomplete` names every run that didn't run or finish in full, each with its conclusion or status, and adds the pending job diagnostics when a run is still going, the rollup is still pending, or a check outside the concluded runs is still pending. At the deadline, the monitor reads the workflow runs even while the rollup is pending, so a run that Actions left queued with no jobs is named; the timeout message says that Actions didn't finish the run, names each run ID and link, adds the pending job diagnostics, and says to push a commit or rerun the run.

`Operator.rerunWorkflow` requires `operate` on the repository's project. A supervisor can request it with a standing project grant. After GitHub accepts the rerun, `CiMonitor` watches matching incomplete waits again. It requires a green rollup and a successful workflow read with no failed, canceled, or running workflows before applying the recorded labels and resolving the failure.

`CiMonitor.applyLabelsAfterGreen` serves the Needs attention action for such a failed run: once the pull request is still at the recorded head, isn't closed without a merge, its rollup reads green, and every workflow run on the head concluded in full, it applies the recorded label changes as green does and resolves the failure, and otherwise fails with `CiNotPassedError`. When GitHub refuses the workflow-run read, in the wait or in `applyLabelsAfterGreen`, the monitor logs a warning and the check rollup decides alone; a rate limit defers the wait. When GitHub refuses the commit-status read, such as without **Commit statuses: read-only**, `unfinishedChecks` reports the check runs alone, and the monitor logs a warning when `failedStatuses` is refused and decides from the failed check runs. When GitHub refuses the check-run read of `unfinishedChecks`, the monitor logs a warning and finds no pending check outside the concluded runs. Rate limits and transient errors on either read defer the wait. The wait reads the workflow runs and then the pending checks before the failed checks, so a check that completes between those reads either keeps the wait pending or shows up as failed. The wait reads the workflow runs before the failed checks, so a rerun that concludes between the two reads delays the decision by one poll and starts no fix for its earlier attempt's failure. A failed check whose job the run read listed as not completed failed after that read, so it also delays the decision by one poll.

Pending CI at the deadline, including a workflow run that hasn't concluded, records an `InfraFailure` with pending job names, elapsed running times, and durations from the last successful workflow run when available. Diagnostic reads have a ten-second limit; unavailable diagnostics still settle the timeout. The labels remain unchanged.

A recorded head with no checks and GitHub mergeability `CONFLICTING` starts the configured fix loop with instructions to merge the base branch and resolve conflicts. Polling the same CI wait again starts no additional fix. Mergeability `UNKNOWN` leaves missing checks pending. Conflict fixes inherit completion actions and use the same admission, approval, and cycle budget as fixes for failed checks. No agent or worker runs while checks remain pending. Loop CI policy is captured when an event matches.

The overview includes every open run and the latest 50 closed runs across the instance. Board cards include a run count, attempt count, aggregate usage, each loop’s latest state, and summaries needed for current actions, activity, and CI handoffs. Task detail and statistics use complete run history. Needs attention includes older unresolved failures.

Board polling uses current runs selected in SQL and aggregate history, including links from older run results. Complete prompts, results, and harvested comments are read for detail views.

The operator HTTP contract includes identifier-only change notices, scoped navigation and attention representations, worker reads, and paginated board cards and task runs. See [Change notices](../../docs/architecture/operator-surfaces.mdx#change-notices).

## Schema contracts

Operator records and errors use nominal Schema brands. Construct `RunSummaryView` and `AttemptSummaryView` explicitly when converting full detail records to summaries. `attentionKey`, `partitionNeeds`, and `gitHubItemKey` are pure functions over validated values. `repositoryEditorEntity` is a pure function over validated configuration records.

Run `pnpm --filter @usine/orchestrator check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

## Step outputs

Worker compositions share the engine's `StepOutputStore` with the runtime database. Custom database layers provide both `RunDatabase` and `StepOutputStore`, allowing recovered completions to store documents before attempt success. Operator run projections continue to use output refs from the stored step result. A full task read (`Operator.task`) lists the outputs of the task's items as `TaskOutputView`s, without their content, and marks an output stale when its commit isn't its pull request's last polled head. `OperatorObservation.runOutput` reads an output by run and name with its gzip body, and answers `StepOutputNotFoundError` both for a missing output and for a run the caller can't read. It answers `StepOutputPrunedError` for an output whose body retention deleted, and `TaskOutputView.prunedAt` gives that time.

`OutputRetention`, part of the runtime composition, prunes step output bodies at startup and every hour: those of items that closed or merged more than `settings.output_retention_days` ago. It reads the setting from `CurrentInstance` on each pass, so a configuration change applies at the next pass. Without the setting, it deletes nothing. A store failure is logged, and the next pass tries again.

`WalkthroughReviewStore` (`@usine/orchestrator/walkthrough-review`) keeps each member's review marks on each step output: the balade viewer's review state, keyed by the acting member, run, and output name. `sqliteWalkthroughReviewStoreLayer` stores them on the application's `SqlClient` with its own migration ledger, and `memoryWalkthroughReviewStoreLayer` keeps them in memory; one contract suite tests both. `OperatorObservation.layer` requires the store, and `runtimeLayer` and `operatorObservationLayer` provide the SQLite adapter on the runtime database. `walkthroughReview` and `saveWalkthroughReview` find the output as `runOutput` does and use `ActingMember` as the key, refusing a request without one with `AccessDenied`. A save fails with `WalkthroughStampMismatchError` when the state's `stamp` isn't the `commit` of the output's walkthrough content, which the viewer stamps; it differs from the output's commit when the walkthrough was compiled again at a later head. The operator API's `walkthrough` group serves both with `read`; the server refuses them to supervisor turns.

Task detail includes each PR's latest projected base and head, aggregate CI state, and review decision. `attemptChanges` contains the recorded checkout base and pushed head for attempts with harvested PR commits, including runs outside the first history page. Attempts that pushed no new commits are included with a base equal to their head; the task page leaves them out of its comparison selector. The project-scoped `pullRequestFiles` endpoint uses `scope=PullRequestFiles` for the whole PR or `scope=CommitRangeFiles` for an attempt; both require `base` and `head`. Older open-PR cursors refresh their payloads once on the next poll to record comparison bases, even when change detection reports no updates. The cursor preserves this refresh across restarts.

A loop with named outcomes in `labels.outcomes` gets one line per outcome at the end of its task, after the label sentence: the outcome's `[usine:outcome <name>]` marker and its `when` text on one line (`outcomeInstructions` in `trigger-submission.ts`). The Submission records the list in `outcomeInstructions`, so `recordedPrompt` excludes it. A loop with one outcome gets no list, unless it has a CI policy: then the list says that an outcome applies only when the agent pushes no commit. A loop with a CI policy ends its task with `CI_INSTRUCTIONS`, which tell the agent to push to the pull request's branch and not to wait for CI. The runtime's `LoopEffects` reads each loop's outcomes from its current definition; the engine applies them when a run succeeds.

## Memory-kill statistics

Task statistics include `memoryKills`, `memoryKillAttempts`, and `repeatedMemoryKillAttempts` across attempts of tasks merged in the selected window. Successful attempts contribute when they recorded memory kills. Attempt views expose available kernel task names and host PIDs through `outOfMemory.processes`, at most `MAX_KILLED_PROCESSES` of them.

SSH worker configuration resolves boxd API and tailnet credentials from named variables. Operator machine views expose boxd region, captured size, snapshot, isolation, and egress allowlist settings with credential variable names only.

`WebUiUrl` in `@usine/orchestrator/run-checks` supplies the public web address for GitHub check runs. The Details link opens the task’s walkthrough tab. A server without a UI omits the link.

## Supervisor event rules

Supervisor rules subscribe through the trigger intake. The event journal deduplicates matching observations and charges the daily and item budgets in the same transaction that queues the turn. The conversation worker runs the turn as the rule's saver with the same permission checks as a member message.
