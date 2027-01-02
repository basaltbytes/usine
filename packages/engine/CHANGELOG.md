# @usine/engine

## 0.10.0

### Minor Changes

- 3b170af: usine keeps a log of what the factory does: runs and their attempts, checks, label changes, board moves, issues and pull requests, and loop pauses, each with who caused it. `GET /api/activity` reads it page by page, with filters for the category, project, item, run, and failures, and MCP clients and the supervisor get it as the `activity` tool. An entry is kept for 90 days, and an upgrade fills the log from the runs, approvals, board moves, and merges that the database already has. The change stream announces each entry with the new kind `activity-entry`; a client built before it treats the kind as unknown and reads everything again. `GET /api/projects/:project/checks/:repository/:head` reads the single checks of a commit from GitHub. `@usine/core/activity`, `@usine/engine/activity`, and `@usine/api/activity` are new, `ItemActivity` in `@usine/engine/item-projection` turns the change of an item into entries, `BoardMoveRecord` has `movedBy`, `writer`, and `answer`, `BoardMoves.record` returns the ID of the move for the new `BoardMoves.answer`, which also adds the entry of an accepted move, `LoopLabelRecord` has `state`, and `GitHubChecks` has `all`.
- 7df6dae: **Breaking**: agent files, their `decision` settings, and `settings.supervisor` have `options` in place of `effort`: write `options: { effort: high }` where you had `effort: high`. The first start moves the stored efforts, and `usine config import` refuses a folder that still has `effort`, so export the folder again or edit its files.
- 473b47b: `ItemProjectionReader.unsettled` and `TriggerIntake.unsettled` return item keys and stored payloads together. `GitHubPolling.checkOpenIssues` compares the stored update times with GitHub and reports changed and missing issues separately in one batched check.
- e474c90: A **Cycle budget exhausted** entry for a pull request shows, in the web UI and the desktop app, its added and removed lines at the first run of the cycle and now, how many times the added lines grew if they grew by more than half, and a link to the latest review. `CycleBudgetNeed` has these facts in `growth` and `latestReviewUrl`, and a source plugin can report them with the optional handler `pullRequest`.
- 91b8765: `RunEngine.handover` closes attempt admission and waits, at most `HANDOVER_LIMIT`, until no attempt prepares its checkout, reattaches, or finishes, without waiting for running agents. `attemptPhases` says what each open attempt does, `deferForUpgrade` defers new attempts without waiting for the running ones, and `startedAt` is the start of the engine. A host that provides `RunEngineHold` holds startup recovery: the runtime builds, but the engine drives no run and calls the executor for none until the effect completes.
- 94fdae5: `ItemProjectionReader.unsettled(repository, source)` replaces `openIssues(repository)`: it returns the keys of the open items of any stream in a repository, lowest number first, so a trigger source can report the items that disappeared from its tool.
- 499b12f: Open runs reserve their item while waiting for approval, a worker or CI. Shared loops can run together until a writer queues ahead of them. A matching CI fix can start while its source waits. Queued trigger matches use the current item access mode and their saved task. Retry and run again identify the run and loop that block them.
- b8d63b9: A loop on any stream can label the GitHub issues that its run opened: set `target: opened_issue` in a `github.labels` effect at an outcome. If the run ends with that outcome and reported no issue, it fails and **Needs attention** shows why.
- 249ba15: Loops can declare named outcomes without labels and use `github.labels` or `webhook.post` at nine moments, including the four ways a run closes. An instance administrator configures webhook endpoints and secrets. Needs attention offers **Send again** for failed webhook deliveries and **Retry label change** for failed closing labels. Each retry uses the original arguments and delivery key. If usine cannot prepare a moment’s effects, **Loop effects skipped** shows why.
  
  The engine replaces its label-specific port with `LoopEffects`, `EffectRunner`, and `EffectApplications` from `@usine/engine/effects`. CI waits store bound effects. Existing label declarations, saved CI waits, and label history carry forward.
- 94fdae5: `LoopSubscriptions` (`@usine/engine/loop-subscriptions`) stores when each loop last became subscribed to its stream, with its trigger key, in the new table `usine_loop_subscriptions`. `subscribe(triggers)` returns each loop's `since`, which moves when the loop is first recorded or its key changes, and `since(loop)` reads it. `LoopControl.unpause` moves `since` too. The engine layers provide `LoopSubscriptions`.
- dbfd081: **Tasks** lists an issue that a run opened as soon as usine reads it from GitHub, with that run, its time and cost, and the name of the item that it came from. **Runs without a card** shows the name of each run's item instead of its key, and links to the issues that the run opened.
- 3ce5368: `@usine/engine/local-sqlite` exports `pendingMigrations`, which returns the migrations that an existing runtime store doesn't have yet and the version that last migrated it, and `recordStoreVersion`, which records that version. `isCurrentBackup` returns whether a file is an undamaged copy of the store as it is now.
- 1736da4: Loops can give agents plugin tools through `tools`, restrict each tool with `with`, and set a per-attempt `tool_budget`. Handlers use the plugin’s credentials on the server. The run page shows actions alongside loop effects. Failed actions appear in Needs attention without a retry option.
- 3756f0b: A run that only merges the base branch into its pull request no longer uses up the cycle budget. On a loop with a `ci` policy, usine refunds the cycle when every commit that the run adds merges a head of the base branch, including a merge with conflict resolutions. A retry withdraws the refund, and usine checks again when the next attempt starts to wait for CI. The limit of three refunds per item and loop between budget resets still applies.
- db87691: Set `charge: false` on a successful loop outcome to refund its cycle. CI fixes qualify when every failed check run and commit status also fails on the base head. Setup requests optional read access to commit statuses for CI refunds on private repositories. Each loop can refund up to three runs per item between budget resets. The fix task names those checks and the base commit. Needs attention and the desk show refunded runs separately.
- 3f9b7bd: Project operators can rerun GitHub Actions workflows from **Needs attention**, `usine rerun-workflow`, or a supervisor permission request. The new `operator.rerunWorkflow` endpoint supports all jobs or failed jobs and their dependents. The GitHub App needs the optional `actions: write` permission. After incomplete CI passes on the same head, usine applies the recorded completion labels and resolves the failure.
- c095ea5: `CycleBudgetReset` has `ciSeen`, which callers state, and `CycleBudgets.markResetsSeen` records that a CI reconcile has seen pending resets, each for its item and generation only. A migration adds `reset_ci_seen` to `usine_item_cycle_budgets`; `CycleBudgets.reset` sets it to false with `reset_pending`, and a reset that is pending at the upgrade starts unseen. `CycleBudgets.acknowledgeReset` leaves a reset that no CI reconcile has seen pending.
- 5658c02: When GitHub, a worker, or its provider can't be reached while an attempt reattaches after a restart, usine tries again until it answers or a member cancels the run. The attempt keeps its worker slot, checkout, and conversation, and the run shows that it is reconnecting, with the last error (`RunView.reconnecting`). Before, the first temporary error ended the attempt. The new instance setting `settings.max_reattach_minutes`, unset by default, limits the time; when it passes, the attempt fails and the log names the limit and the last error. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. A provisioned machine from before the restart stays until usine has checked it for the attempt's checkout, also while the provider answers 404 for the machine but still lists it. In `@usine/executor`, `Executor` has the new method `maxReattachMinutes`, and `prepare` takes the retry of a reattachment as an optional second argument. `StepExecution` in `@usine/engine` has the new field `itemKey`. `MachineUnavailableError` has the new field `finding`, which tells a machine that is gone or a refused token from a failure that can pass, and `WorkerMachines.adopt` holds a machine without asking its provider.
- db87691: Needs attention lists a session’s remaining background work after its answer has waited 15 minutes. Operators can select **Return the answer now** to stop that work and return the stored answer. The default wait remains unlimited.
- a9d333a: The run page and the run drawer have one short header: the issue's number and title, then the state with its time, what asks for the approval or why the run failed, the worker, the loop, and the model with the harness's icon. The rest is in a card on the state and in the **More actions** menu, where **Cancel run** asks once more in place. The sidebar of the web app has a **Running** group with what waits for you and the runs in progress, each with a card that shows the tool call in progress. Codex has the OpenAI mark. For API clients, `approvalReason` of a run and of `ApprovalNeed` is replaced by `approvalDecision`, an `ApprovalDecision` of `@usine/core/run/approval` with the condition, what decided it, and who set each label; runs opened before the upgrade have `null`. `RunningAttemptView` has `currentCall`, and `ApprovalNeed`, `RunFailureNeed`, `BackgroundWaitNeed`, and `CycleBudgetNeed` have `brain`, `worker`, and `startedAt`, with `outOfMemory` on a failure. A plugin's `approval` handler returns `labels` and `askLabel` in place of `notes`, and `required` with a `basis`.
- 58faf80: Install `@usine/plugin-sentry` to trigger triage on new errors, regressions, and escalations. Agents can inspect events, archive noise, and resolve issues with server-side tools. Loops can react to closed runs and new needs through `usine.run` and `usine.need`. Plugins can subscribe to run closures and need changes across the instance. Sources can read a previously stored item with `intake.previous` and return `CurrentItem.Superseded()` to skip a queued event without removing its item.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
- e76b0ec: `usine up` starts whether or not its workers answer. Before, the server exited when every worker failed its startup check, and one worker that hung kept the attempts of all workers waiting for up to 10 minutes. Each startup check now runs in the background for at most 60 seconds, and the attempts on a worker resume as soon as that worker's check passes. A worker whose check fails or runs out of time is unavailable, with the reason, and usine checks it again after 1, 2, 5, and 10 minutes. `usine up` prints `Worker <name> is unavailable:` with the reason for each one. The attempts of a worker that ran out of time keep their slots, checkouts, and machines until the worker answers, and an attempt reconnects once its worker passes a check. `GET /api/ready` returns HTTP 200 once the routes are installed, without waiting for worker checks or attempt recovery. When the provider of a provisioned worker doesn't answer its check, the check tries again up to twice, unless it has already taken 5 seconds. In `@usine/engine/step-executor`, `WorkerStartupChecks` is the service through which a host tells the engine when a worker's startup check ended; without it, the engine treats every worker as checked. `WorkerStatus` in `@usine/orchestrator` has the new field `startupFailures`. The new entry point `@usine/executor/check-limit` exports `withinCheckLimit` and `isUnansweredCheck`.
- 3ce5368: The SQLite store subpaths export their migration ledger: its table and the names of its migrations. Pass these ledgers to `pendingMigrations` of `@usine/engine/local-sqlite` to check a whole runtime store.
- bec6fea: Agents and loops accept an optional `workers` list of configured workers, and a run uses only the workers that both its agent and its loop allow. **Edit and retry** refuses to change a run's agent when either agent sets `workers`.

### Patch Changes

- ef995b1: The HTTP contract that clients use is in the new package `@usine/api`, published at its own version, 0.1.0, which depends only on `@usine/core` and `effect`. `UsineApi` at its root is the whole instance API; `@usine/api/operator`, `/auth`, `/setup`, `/providers` and `/changes` hold the groups, and `/overview`, `/board`, `/task`, `/run`, `/transcript`, `/desk`, `/needs`, `/configuration`, `/statistics`, `/conversation`, `/workers`, `/upgrade` and `/github` hold the view schemas. `@usine/orchestrator/operator` no longer re-exports the view schemas, and `@usine/orchestrator/operator/http` keeps only server helpers. `@usine/core` adds `attention`, `checks`, `configuration`, `expression`, `trigger`, `files`, `pull-request` and `run/submission`, and takes the schemas that views embed from `@usine/config`, `@usine/engine`, `@usine/executor`, `@usine/agents`, `@usine/expression` and `@usine/github`, which re-export them. `ProviderStatus` and `ProviderLoginView` move from `@usine/gateway` to `@usine/api/providers`. The server answers the sign-in, setup and provider endpoints from their declared groups, so each answer is encoded with its declared schema. The wire JSON, cookies, redirects and the OpenAPI document are unchanged, with two differences in status on those endpoints: a request body over 4 MiB gets HTTP 413 with an empty body instead of HTTP 400 with an `AuthenticationError` body, and a body that doesn't decode gets HTTP 400 before the HTTP 409 and HTTP 503 checks, such as adding a member while the instance acts as a personal identity, or a setup or provider request while the server has no setup or provider service.
- 905f42e: Each object that the operator API returns says what the caller may do with it now, in `can`: one entry per operation, allowed, or refused with a `Message` (a code, its data, and a sentence) that says why. A refused permission comes before a refused state. Runs replace `canApprove`, `canRetry`, `canResolveFailure`, `canApplyCiLabels`, `canCancel`, and `canRunAgain` with `can` entries for every run operation, and add `failureUnresolved`. Board cards carry `move`, stalled items the action that unblocks them, needs their dismissal and the operations of their buttons, loops `pause` and `unpause`, workers `runPreflight`, projects the configuration entities the member may create there and whether they may talk to the supervisor, and `GET /api/auth/session` the instance's `can` and the `grantable` grants of a token. `mergeCheck` answers `{ pullRequest, head, method, can: { merge } }`: it refuses a member without maintain with `access.denied` before it reads GitHub, and otherwise with one `merge.*` code per refusal or `merge.no_method`; `mergePullRequest` refuses with `MergeRefused` and the same code. A member's change stream sends a reset when their permissions change. A configuration entity's and a revision's entries follow the rule that the editor checks when it saves: a project's maintainer may change only its lanes, and creating or deleting a project needs instance admin. `GET /api/auth/session` becomes stale on a configuration change. `@usine/core` adds `@usine/core/message`, `@usine/core/can`, and `@usine/core/display` (`Notice`, `OpenAction`, `Field`), and `RunState.operatorActions` names its keys by operation. `boardTaskRuns` moves to `@usine/api/board`.
- 38a8040: A CI attempt whose jobs GitHub canceled, such as one that a watchdog canceled or whose job reached its time limit, is no longer recorded as a CI failure. The run starts no fix, spends no cycle, and waits for a rerun until the CI timeout. When the rerun passes, usine applies the completion labels. Without a rerun, the run needs attention, but statistics don't count it as an agent failure. A run's only failed job counts as a gate job, which starts no fix, if the workflow file lists a canceled or unfinished job in its `needs`, directly or through skipped jobs. A green check rollup no longer applies the completion labels while a workflow run on the head has failed. `WorkflowJob` in `@usine/github/checks` has `canceled` and `needs`, and its `failed` excludes canceled jobs. Job IDs in `@usine/github/checks` have the brand `WorkflowJobId`, and run IDs `WorkflowRunId`. `CiIncomplete` has `canceled`, and `InfraFailure` has `ciCanceled`.
- 22ce795: After a provider capacity refusal, the first waiting run that gets a worker slot tests the provider. A run limited to a busy or paused worker no longer keeps the other runs waiting.
- 1bc3ee2: An attempt no longer ends as a success with nothing pushed when Claude Code restarts while a background command runs. The restarted process first reports that command with an empty result without a model turn; the session skips it and answers the message that continues the work. If such a result, or only an idle signal, ends a turn that follows an answer that waits for background work, the session still returns that answer. Any other successful empty result of Claude Code fails the session with "The agent session ended without an answer", unless queued user turns follow it, and so does a turn that the model answered in and that goes idle without a result, unless a message that starts another turn is pending. A message that arrives after a turn's result and before Claude Code is idle, or within the five minutes after the background work ends, gets its own answer instead of the earlier one, and a process restart sends it again if Claude Code didn't read it. If Claude Code cancels the message, the message is reported unread and the session returns the earlier answer. When a loop requires CI and a session ends as a success without its branch on origin, the attempt fails with "The agent session ended without pushing its branch.", and its checkout is salvaged. A run whose checkout is still at the head of the pull request that started it isn't affected. usine retries the attempt once, from the salvage if it was pushed, unless the attempt reported issues or the run has no automatic attempts left. A restart keeps the failure. The message names the processes that the kernel killed for memory in the attempt's container, with the memory limit. `@usine/core/attempt/failure` has `InfraFailure.branchUnpushed`, which `agentFinished` excludes, and `isBranchUnpushed`, `@usine/core/attempt` has `describeOutOfMemoryKills`, and `@usine/core/ci` has `startingHead` and `unpushedBranchFailure`. `AttemptRuntime.recordResult` and `AttemptJournal.recordResult` also accept an `AttemptFailure`, which `finished` returns as `FailureRecorded`.
- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- c400b70: The credential holder that keys a provider capacity group comes from the provider of the attempt's model, as the executor's credential route does. Behind a gateway that holds only the OpenCode Go key, an OpenCode attempt on an OpenAI model is grouped under its worker, whose key it uses, so two such workers no longer share a capacity wait. `CredentialHolderOf` in `@usine/core/worker` takes the brain's harness and model instead of the harness.
- 0abd87c: A restart during an attempt's preparation no longer uses up one of the run's three automatic attempts. An attempt that a restart ends before its agent starts, for example while it waits for a machine, stays in the run's history, and the run starts again however many such restarts there were. The new attempt doesn't repeat the label changes and webhooks of the `start` moment that already applied. Attempts whose agent had started, and preparations that fail by themselves, still count. The new optional key `cutBeforeAgentStarted` of `InfraFailure` marks the ended attempt, and `isCutBeforeAgentStarted` of `@usine/core/attempt/failure` reads it.
- 94fdae5: A migration renames the sources of the stored GitHub item projections from `issue` and `pr` to `github.issue` and `github.pr`, the names of their streams, and the open-issue check reads `github.issue`.
- 76fec66: A stopping server also waits for the results of an agent that finishes while the handover waits for a supervisor turn, within the same five minutes in total. `RunEngine.handover` takes the work that the host ends meanwhile.
- 76fec66: A restart no longer delivers an outcome, question, or blocker effect a second time when the stop cut its delivery and the effect isn't idempotent, such as a plugin's comment. The operator checks whether it applied. For an outcome, the attempt fails, and picking the outcome again delivers the effect. A question or blocker keeps its result, and its effect stays failed.
- 94fdae5: A data migration moves the GitHub poll cursors (`github-poll:<repository>`) and the webhook delivery cursor (`github-deliveries:<installation>`) to `plugin:github:poll:<repository>` and `plugin:github:deliveries:<installation>`, where the `github` plugin's cursors live, so no repository is polled from scratch after the upgrade.
- 94fdae5: Schemas that a plugin names are now declared in `@usine/core` and re-exported from their former subpaths, so imports don't change: `Source` and `Environment` with its parts from `@usine/expression/expression-engine`, the submission results and `RevokeScope` from `@usine/engine/engine`, `CursorKey` from `@usine/engine/cursor`, `DeclaredLabel` and `GitHubLabelColor` from `@usine/config/label`, and `RepositoryLabel`, `RepositoryLabelName`, and `RepositoryLabelColor` from `@usine/github/polling`. `@usine/expression` now depends on `@usine/core`.
- 634ca4e: If usine can't prepare one of an outcome's inline changes, such as a label for an opened issue when the run reported none, it applies none of them. When an outcome's changes fail after the run opened issues, the failure lists those issues so that you can check for duplicates before you retry.
- be35db3: After a restart, a run whose attempt already finished records the stored result without waiting for a worker slot. A run limited to a paused or busy worker no longer stays **Running**.
- 28a98b1: Transcript entries refresh the open run, desk, and statistics without reloading boards, tasks, attention, and navigation on every entry. Needs attention still refreshes when a worker stops responding or recovers, a background wait changes, or a pool reports its limits. Applied interventions still refresh those views immediately. Increases in token usage refresh them at most once every 30 seconds per attempt.
- 586f618: `usine upgrade` checks the plugins that the instance declares before it installs: it reads each plugin's peer range on `@usine/plugin` from the installed package, or from the npm registry when the package isn't installed, and compares it with the `@usine/plugin` version of the target release. During 0.x and 1.x, it refuses a release that a declared plugin doesn't accept and names the plugin. From 2.0.0, it writes an `overrides` entry in the instance's `package.json` for each plugin of the previous major that the release serves through an adapter, so that npm installs the plugin without `--legacy-peer-deps` or `--force`, and says which plugins run through the adapter. It removes an entry when the plugin accepts the release or isn't declared, and updates the entries also when `@usine/server` is already at the target release. `usine upgrade --check` lists these plugins. `@usine/engine/local-sqlite` exports `runtimeStoreReaderLayer`, a read-only `SqlClient` over an existing runtime store.
- 580c61f: A slow or failed verification of a finished attempt's pull request no longer runs the agent again. Each try of the verification has 30 seconds instead of 10. A verification that times out or whose `git` read fails repeats, up to three tries with backoff. Each GitHub read still makes up to three calls within a try. If a read fails all three and no other candidate branch or pull request verifies, the verification ends without another try. If the verification fails, the run fails in **Needs attention** with the reason of the last try, keeps the agent's report and commits, and waits for the operator. `InfraFailure.agentFinished` marks this failure, and `isAutoRetryableFailure` refuses it. Each read logs its command, duration, and outcome.
- 0937b22: A retry can report an issue that an earlier attempt of the same run opened. Verification rejects issues created between attempts or during overlapping work by the same agent on the same item in another run. Comments and reviews still belong to individual attempts.
- Updated dependencies [3b170af]
- Updated dependencies [ae9702f]
- Updated dependencies [ef995b1]
- Updated dependencies [4d9c518]
- Updated dependencies [7df6dae]
- Updated dependencies [905f42e]
- Updated dependencies [38a8040]
- Updated dependencies [5cf410b]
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
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [1736da4]
- Updated dependencies [586f618]
- Updated dependencies [56ce3d3]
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
- Updated dependencies [7555b53]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [52f73d9]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [b971c8c]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
- Updated dependencies [bec6fea]
  - @usine/core@0.11.0

## 0.9.1

### Patch Changes

- Updated dependencies [ec70db4]
- Updated dependencies [d97babd]
  - @usine/core@0.10.0

## 0.9.0

### Minor Changes

- 6676181: A project maintainer can merge a task's pull request from its task page with **Merge**, which sends the head that the page shows and confirms the pull request, the merge method, and the head's short SHA. usine refuses the merge, and the button says why, when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head hasn't passed (usine's own check runs, such as a walkthrough, don't count), or a run of the task is queued or running. A project's `release_branches` lists the head branch patterns that usine never merges, and a repository's `merge_method` names the method, else usine uses squash when the repository allows it, else merge, else rebase. The task's history lists each merge, and usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request. The operator API adds `mergePullRequest` and `mergeCheck` at `/api/projects/:owner/:repository/pulls/:item/merge`, which `usine mcp` serves as tools; a supervisor turn's merge is a permission request that only **Allow once** answers. `@usine/core` adds `@usine/core/merge`, `@usine/github` adds `GitHubMerges` at `@usine/github/merge`, `@usine/engine` stores merges in `usine_pull_request_merges` through `PullRequestMerges` at `@usine/engine/pull-request-merges`, and `@usine/orchestrator` adds `PullRequestMerger` and `TaskView.merges`.
- 96e0008: `StepOutputStore.readCompressed` returns an output's metadata and its stored gzip body without decoding it, only for a succeeded attempt. `decompress` decodes that body to its JSON text, and fails with `EnginePersistenceError` for a corrupt body.
- 8885678: `StepOutputStore.prune(closedBefore)` deletes the body of each output whose item closed or merged before `closedBefore`, records `prunedAt` on its metadata, and returns how many bodies it deleted. `list` still returns a pruned output with its `prunedAt`, and `read` and `readCompressed` fail with `StepOutputPrunedError`. `memoryStepOutputLayer` takes an optional reader of item close times.
- 15641bd: A pull request loop can set `check`, the name of a GitHub check run, such as `usine/walkthrough`, that usine posts on the head of the pull request that started each run: in progress once an attempt starts, success when the head has a stored output of the loop from this run or an earlier one, failure when the run closes without one, and cancelled when you cancel it. Each run has one check run, whose **Details** link opens the pull request's task page, and the loop form and the Flow drawer edit the name. The GitHub App now requests **Checks: read and write**, which an installation may withhold: runs then succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. CI waits leave out the check runs that the App posts, so they never hold or fail a wait. `@usine/core` adds `@usine/core/check-run`. In `@usine/engine`, `Submission` and `RunSnapshot` add `check`, `usine_trigger_events` adds the nullable `check_name` column, and `@usine/engine/run-checks` stores each run's check run in `usine_run_check_runs`. `@usine/github` adds `GitHubCheckWriter` at `@usine/github/check-writer`, `Installation` adds `checks`, and `tokenPermissions` takes the installation's grants. `@usine/orchestrator` adds `RunChecks` and `InstanceOrigin` at `@usine/orchestrator/run-checks`.

### Patch Changes

- Updated dependencies [6676181]
- Updated dependencies [15641bd]
- Updated dependencies [105f5eb]
  - @usine/core@0.9.0

## 0.8.0

### Minor Changes

- 7eb9be0: A repeated reset of an answered cycle budget ask now checks `operate` on the project of the ask's repository, so a project operator gets the empty list that an instance admin gets instead of an access error. `CycleBudgets.answeredAskRepository` in `@usine/engine/cycle-budget` returns the repository of an answered ask.
- 2cc7a34: Billing pools are data that each harness declares in the harness catalog, so a harness or a login with its own plan adds its pool without changes to usage, statistics, plan windows, or the web app. The pools that usine records stay the same: API keys, the Claude plan, and the ChatGPT plan, and stored records read as before.
  
  Usage and statistics list pools in catalog order under the labels that the catalog declares, and price usage in a plan pool as an estimate. `GET /api/configuration/capabilities` returns the catalog's `pools`, and usage, statistics, and pool warnings return each pool's `label`. A pool that the catalog doesn't declare, such as one of a removed harness, follows the declared pools under its ID, and its price is an estimate because usine can't tell how it was billed.
  
  - `@usine/core/agent/pool`: `BillingPool` moves here from `/agent/session` and becomes a branded camelCase ID that validates syntax only, like `Harness`. `PoolDescriptor` declares a pool's `id`, `label`, `billing` (`plan` or `metered`), and `windows` (`none`, `together`, or `separately`). `BillingPools` is a required service with the catalog's pools. `declaredPool(pools, id)` returns the pool that `pools` declares with that ID, or, for an undeclared pool, an `UndeclaredPool` labelled with its ID, with `billing` `unknown` and no plan windows.
  - `@usine/agents/harness`: `apiKeys` is the pool of usage billed to a provider API key. `HarnessDescriptor.pools` lists the descriptor's `HarnessPool`s, each a pool and the credential routes that determine it at admission, and `HarnessCatalog.pools` lists each declared pool once, in catalog order. The catalog refuses a pool ID that two harnesses define differently. `/pi/authentication` exports `piLoginPools`, the plan pool of each Pi subscription login that usine accepts; `requiredPiPool` and `resolvePiPool` return a `BillingPool`, and `PiPool` is removed.
  - `@usine/engine`: `RunStore` keeps an omitted window of a pool whose windows are reported `separately` in `BillingPools`, as it kept Claude plan windows before. `RunStore.layer` and the engine layers of `/local-sqlite` require `BillingPools`.
  - `@usine/orchestrator/operator`: `PoolUsageView`, `TaskPoolUsageView`, `PoolTokensView`, and `PoolLimitNeed` have a `label`. `RunUsageReader`, `OperatorObservation`, `Operator`, `TaskReader`, and `OperatorStatistics` read the pools from `BillingPools` when their layers are built, and `/board/projection`'s `projectBoard` takes the pools after its Runs.
  - `@usine/server`: provides `BillingPools` from the harness catalog for the server's lifetime.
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
- c8ea557: A CI handoff that names a merged pull request now fails with "pull request #<n> is merged" instead of "is closed". When a detached checkout's head is only on `refs/pull/<n>/head`, harvesting now also requires the pull request's head on GitHub to be that commit. A verified handoff keeps only the open pull requests from the attempt's repository among the others that GitHub's commit-to-pull-request index lists at its head, so a closed pull request at the same head no longer appears in the run's changes.
  
  `harvestFacts` now requires its `handoff` argument, and `StepExecution.requiresCi` and `CheckoutRequest.requiresCi` have no constructor default, so a caller that forgets either value fails to compile. `retryTransient` accepts a refinement and passes `onRetry` the narrowed failure.
- 59274dc: Breaking: a CI wait no longer takes an agent handoff, and a loop declares the labels to change when CI passes in `labels.on_green`, with no compatibility period. `on_green` has `add` and `remove` for the item that started the run and the same pair under `pull_request` for the pull request whose CI passed; `on_green: {}` changes no label. An issue or pull request loop with a `ci` policy must declare it, a loop without one can't, and a pull request loop can't set `pull_request`. `ci.on_green` is removed: a loop file with it fails validation with a message that names `labels.on_green`, and when the store opens, it quarantines a stored loop with it, or an issue or pull request loop with `ci` and no `labels.on_green`, while the other loops run. The `[usine:awaiting-ci]` handoff is removed: the generated task tells the agent to push to the pull request's branch and not to wait for CI, every wait starts from the pull request and head that usine harvests from the checkout, with the fix loop and timeout of the loop, and a report that still ends with the marker is ordinary text. The wait records the label changes of `on_green` when the attempt ends, and a CI fix inherits them. A wait that lacks the loop's changes, because the loop wasn't configured when the attempt ended or because an earlier version recorded the wait and read `ci.on_green` only when CI passed, applies its recorded changes when CI passes and fails the run in Needs attention with a `MissingLabelsFailure`, which names the loop and asks the operator to apply its labels, and which statistics don't count as a failed run or attempt; a merged pull request passes as before. A CI fix of such a wait inherits its recorded changes and the loop whose changes they lack, so green CI on the fix asks for that loop's labels too. **Apply CI labels** on such a wait applies the recorded changes, resolves the failure, and logs a warning that names the loop and the reason. On a pull request loop with a `ci` policy, an attempt that leaves the pull request's head at the trigger's `headRefOid` starts no wait: its report must name a declared outcome, even for one outcome, or the run fails in Needs attention with a message that says the attempt pushed no commit. A pull request loop with a `ci` policy can now declare outcomes, which apply only then; an outcome marker on an attempt that pushed a new head is ignored. An issue loop with a `ci` policy can't declare outcomes and fails with a schema error at `labels.outcomes`. Green CI on a wait that records the loop's changes passes even when they change no label. API changes: `@usine/core/ci` removes `AWAITING_CI_MARKER`, `handsOffCi`, and `ciHandoff`, drops `pullRequest` from `PullRequestNotFound` and `BranchNotAtHead`, keeps `HeadMismatch` and `PullRequestNotOpen` only so that stored results decode, and adds `greenLabelMutations`, `CiLoopLabels`, `CiMissingReason`, `CiMissingLoopLabels`, `missingLoopLabels`, `CiHandoff.loopLabels`, which a stored wait without it decodes as `unrecorded`, and `CiHandoff.missingLabelsOf`; `@usine/core/attempt/failure` adds `MissingLabelsFailure`; `@usine/core/loop` adds `LoopGreenLabels`; `harvestFacts` and the executor's `DurableCheckout.harvest` drop the handoff argument. `@usine/config` removes `LoopCiPolicy`, `LoopCiLabelMutation`, `loopCiPolicy`, `evaluateOnGreen`, and `onGreenEnvironmentFor`, so `LoopFile.ci` is a `CiPolicy`, and adds `LoopLabels.onGreen`, `retiredLoopKeys`, and `RETIRED_CI_ON_GREEN_MESSAGE`. `@usine/engine` adds the label writer’s `onGreen` method, which returns `None` only for a loop that isn't configured, `Submission.ciInheritedMissingLabels`, and the required `CiGreenLabels` argument of `RunStore.finishAttempt`. `@usine/orchestrator` adds `MissingLabelsFailureView`, removes `CiLabelExpressionError`, which `POST /api/runs/{runId}/apply-ci-labels` no longer returns, and drops the instance argument of `CiMonitor.applyLabelsAfterGreen`.
- 1195c25: A run whose agent's harness doesn't offer its model or reasoning effort fails after one attempt with `ConfigurationFailure`, which names the agent, the harness, and the model. The coordinator reads `UnknownModelError` and `UnsupportedEffortError` from a child as `ChildMisconfigured` instead of an infrastructure failure, so the engine no longer retries it, and a capacity group that the attempt tested stays at capacity for the next waiting run. OpenCode reports a missing gateway slot, an unreachable provider, or a model that it turned off as `PoolUnavailableError`, which stays an infrastructure failure. While the loop's newest run on an item has an unresolved configuration failure of the same agent definition, the loop opens no new run for the item, including for an event that the item queued during that run, and the board shows the item as `ConfigurationHeld` with that run; its card names the agent to edit and offers **Retry**. A sighting with a changed agent opens a run with the current agent, and a queued trigger match takes the loaded definition of its loop's agent at its recheck, also when GitHub can't be read. `POST /api/runs/:runId/retry-with-current-agent` and **Retry with current agent** retry a failed run with its task and the loaded definition of its agent. The run page offers it whenever the agent changed, and the board card offers it instead of **Retry** when the agent changed after a configuration failure, which the desk reports as `agentChangedSinceConfigurationFailure` on `RunFailed`. **Needs attention** names the agent and says that the fix is the agent or the harness on the worker.
- 292f47d: Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/sql-sqlite-node` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). `layerWithDatabase` and `runIdFor` require `Digest` from `effect/crypto` instead of `Crypto`. The layers of `@usine/engine/local-sqlite` provide `Digest` themselves, so their requirements don't change.
- e8003db: Attempts can run without a Pi parent session. `RunSpec.parent` selects the coordinator: `pi`, the default and the value that stored attempts decode as, or `none`, which runs the attempt on the event-driven coordinator. `RunSpec.outcomeLabels` gives that coordinator the labels the engine verifies after a success: `RunSnapshot`, `StepExecution`, and `CheckoutRequest` carry the outcome labels saved with the Run's Event, and preparation copies them into the `RunSpec`. Configuration doesn't set `parent: none` yet, so every configured attempt still runs its Pi parent.
  
  The event-driven coordinator starts one child with the rendered task and turns the child's end into the attempt's outcome: a report completes it, a reserved marker fails it with its typed failure, a provider capacity refusal fails it with `ProviderCapacityFailure` and the time the usage limit resets, and a launch or transport failure fails it with `InfraFailure`. Each lifecycle event goes through the `WakeUp` seam, and `WakeUp.rules` applies the event's rule, so the coordinator needs no model credential. Its state lives in the attempt journal in the runtime database: an orchestrator restart resumes the open child, applies a decision recorded before its transition, reads a child's recorded outcome instead of starting another child, and replaces a child that couldn't resume once within the child-session budget. Its outbox sends envelopes that the transcript didn't acknowledge again. A cancel settles an attempt without an outcome before its child stops, so a restart doesn't resume it. It refuses operator input for now.
  
  `@usine/durable/live` routes each attempt to the runtime that started it and requires the runtime database's `SqlClient` for the attempt journal; the orchestrator's `runtimeLayer` and the exe.dev engine layer take the shared database layer. `AttemptJournal` adds `startDelegation`, `saveProgress`, `settleDelegation`, `settleOpen`, `recordResult`, and `recordUnsupervised`, and a second migration adds their columns. `@usine/durable/testing` exports `routedRuntimeLayer`, and its `layer` runs attempts through the router.
- cb70a0c: A loop can declare `labels` with the label changes that usine applies to the run's item: `on_start` when an attempt starts, before the agent runs, and `on_question` and `on_blocked` when an attempt ends with a question or a blocker. Each change has `add` and `remove` lists. usine applies `on_start` only once the attempt has started, so a run that waits for approval or a worker keeps its trigger label; if GitHub refuses it, the attempt fails with a retryable `InfraFailure` and the agent doesn't start. A refused change on a question or blocker keeps the outcome, and Needs attention names it. A schedule loop can't set `labels`, and an undeclared label logs a warning. The task of such a loop tells the agent that usine moves the item's labels. The loop page lists the changes, and the run page shows them apart from the agent's own changes. `@usine/core/loop` exports `LoopLabelChange` and `LoopLabelMoment`; `@usine/config/loop` exports `LoopLabels`, `labelChangeAt`, and `declaredLabelNames`; `@usine/engine/loop-labels` exports the loop label writer port that engine hosts provide and the loop label records store; the operator API adds `LoopLabelsView`, `LoopLabelsChangedView`, and `LabelChangeFailureView`.
- 53d8927: Breaking: a loop declares its successful ends as named outcomes in `labels.outcomes`, which replaces `outcome_labels` with no compatibility period. Each outcome has a kebab-case name, a required `when` text, and optional `add` and `remove` lists. The agent starts its final report with `[usine:outcome <name>]`, and usine applies the outcome's label changes, records the outcome on the attempt, and the run succeeds. usine appends one line per outcome to the task and leaves it out of the recorded prompt; a loop with one outcome needs no marker. A report without a marker or with an undeclared name, or an outcome label change that GitHub refuses, fails the run with an `AgentFailure` in Needs attention, where the operator picks an outcome to close the run as succeeded, also through `POST /api/runs/{runId}/pick-outcome`. A loop with a `ci` policy can't declare outcomes. A loop file with a non-empty `outcome_labels` fails validation with a message that names `labels.outcomes`, and a stored loop with it is quarantined while the other loops run; rewrite it with `labels.outcomes`. The empty `outcome_labels` that earlier versions exported and stored for every loop is ignored with a warning in a loop file and removed from a stored loop when the store opens. `@usine/core/loop` replaces `OutcomeLabels` with `OutcomeName`, `LoopOutcome`, `LoopOutcomes`, and `markedOutcome`; `StepResult` adds `outcome` and `RunState.Failed` adds `pickableOutcomes`. `@usine/engine` removes `@usine/engine/completion-check` and `Submission.outcomeLabels`, adds the label writer’s `outcomes` method, `RunEngine.pickOutcome`, `Submission.outcomeInstructions`, and `OutcomeLabelsRefusedError`, and drops the `outcome_labels_json` column. `@usine/config` removes `UndeclaredOutcomeLabelWarning`, and `@usine/executor` and `@usine/durable` drop the outcome labels of `CheckoutRequest`, `RunSpec`, and the coordinator context. The operator API removes `outcomeLabels` and `undeclaredOutcomeLabels` from `LoopFileView` and adds `LoopLabelsView.outcomes`, `RunView.pickableOutcomes`, `RunFailureNeed.outcomePick`, and the `outcome` of each succeeded or failed attempt.
- 250f236: A paused loop now starts no attempt: a run that is queued for a worker, waiting for a retry, or approved while its loop is paused waits for the unpause, even when a worker slot frees, and an attempt that already runs finishes. A run of a paused loop leaves its capacity group when its turn comes, so runs of other loops in that group keep starting; an operator retry of a held run that waits for its provider starts its attempt at the unpause. An attempt that a restart interrupted fails before its run is held, and removing or renaming a paused loop resumes it, so its held runs start. `LoopControl.awaitUnpaused` in `@usine/engine/loop-control` waits until a loop is unpaused. The desk lists such a run's item as not moving because the loop is paused, the run page says **Held while the loop is paused**, and the loop's **Pause** and **Resume** controls say what they do to held runs.
- 2a76a52: Outcome label verification counts only the labels that an attempt's GitHub account added during that attempt, or that an earlier attempt of the same run added during that earlier attempt. Local, SSH, and Cloudflare workers write as the GitHub App's bot, which usine also uses for `on_green` labels, so a label added between two attempts no longer counts for the retry. A timeline of more than ten pages falls back to the current labels without a retry. Other responses that usine can't use, such as a body that fails partway through, are retried like transport failures. `GitHubItemHistory.appChanges` fails with the new `GitHubTimelineTooLongError` for a timeline of more than ten pages.
  
  `Attempt.workerKind` records the kind of the attempt's worker when it starts, and the check reads each attempt's GitHub account from it, so a later change to the worker's kind doesn't change the account. Older attempts have none and use their worker's configured kind. The SQLite store adds a nullable `worker_kind` column to `usine_attempts`. A `StepExecutor` lease (`WorkerLease`) has a required `kind`: the kind of the leased worker.
  
  `FailedAttemptView.report` is the final report that a failed attempt kept, set in run detail reads and null in run lists: the report that the completion check rejected, or the report that handed off to CI before CI failed, timed out, or ended incomplete. The run page and run drawer show it under **Final report**, after the failure.
- 360d371: `outcome_labels` entries use the GitHub label name rules and messages: a trimmed name of at most 50 characters. A loop file whose outcome labels differ only in letter case is rejected, because GitHub compares labels without case. A schedule loop that sets `outcome_labels` fails schema validation, because its runs have no item to label. An outcome label that `usine.yaml` doesn't declare under `labels` adds an `UndeclaredOutcomeLabelWarning` to `LoadedInstance.warnings` and logs `Loop outcome label is not a declared GitHub label` when the instance folder loads and each time `CurrentInstance` installs a configuration. The loop still loads. `logConfigWarnings` in `@usine/config/instance` logs these warnings.
  
  The SQLite configuration store rewrites stored loops that earlier versions accepted and these rules reject, so the stored configuration keeps loading. When it opens, it removes a schedule loop's outcome labels and each label that repeats an earlier one in a different letter case, records the change as one revision without an actor, and logs each loop. If the upgraded configuration is still invalid, the store leaves the stored loops unchanged and logs a warning with the problems. **Configuration > History** shows a stored agent or loop value that the current rules reject as YAML of its stored fields, through `formatRevisionEntity` in `@usine/config/folder-codec`, instead of failing to load the revision.
  
  `GitHubLabelName` and `canonicalLabelName` are exported from `@usine/core/label`; import them from there instead of `@usine/config/label`. `OutcomeLabels` in `@usine/core/loop`, and the `outcomeLabels` field of `Submission` in `@usine/engine`, now contain `GitHubLabelName` values.
  
  The loop detail page in **Configuration > Loops** lists a loop's outcome labels and warns about undeclared ones. `LoopFileView` in the operator API adds `outcomeLabels` and `undeclaredOutcomeLabels`. The loop form writes `outcome_labels` only when the loop sets at least one label.
- 2882f71: A CI wait no longer treats a partially created GitHub Actions run as green or as a failure for the fix loop. Before it applies completion labels or starts a fix, usine reads the latest run of each workflow on the recorded head. When a run concluded `failure` or `cancelled` with no failed job, such as a run whose jobs Actions never created, the wait ends in **Needs attention** as an infrastructure failure that names each run ID and link. usine applies no completion labels and starts no fix. A failed job or failed commit status on the head still starts the fix loop without waiting for other workflow runs, except a gate job that failed only because jobs it needs stayed queued. Before the CI deadline, CI that ran only in part keeps the wait pending while a check outside the concluded runs, such as a commit status, is still pending. If GitHub refuses the commit-status read, such as when the App lacks the optional **Commit statuses: read-only** permission, usine decides from the check runs alone. A job that fails while usine reads CI waits for the next poll. Otherwise, a workflow run that hasn't concluded keeps the wait pending, even after its last job finished and the checks read green, until the CI deadline. usine doesn't rerun workflows, so the App doesn't need **Actions: read and write**; rerun the named runs and apply the completion labels after the checks pass.
  
  `GitHubChecks.workflowRuns` from `@usine/github/checks` returns runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records and runs that haven't concluded as `RunningWorkflowRun` records. `GitHubChecks.unfinishedChecks` returns the check runs and commit statuses on a head that haven't completed as `UnfinishedCheck` records; when GitHub refuses the commit-status read, it returns the check runs alone, and `CiIncomplete` from `@usine/core/ci` is the CI resolution that settles the wait.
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
- 1c8bcea: A trigger event now stores the name of the Board lane its item was in when the event was submitted, so a task's history keeps a run under the lane it was triggered from after the lane is renamed. The lane is the one that has a label of the item at that time: for a CI fix, a label of the pull request as the failed CI left it, and a run opened by **Run again** keeps the lane of the run it repeats. For an event recorded before this version, the task read still names the lane among the current lanes that has a label the event's item had. In `@usine/engine`, `Submission`, `RunSnapshot`, and `RunSummary` add `lane`, and `usine_trigger_events` adds the nullable `lane` column. In `@usine/orchestrator`, `triggerSubmission` takes the `lanes` of the repository's Board.
- c7f39bc: A CI wait now tells a stalled or incomplete GitHub Actions run apart from red CI, and explains how to recover. At the CI deadline, usine reads the workflow runs on the recorded head even while the checks are pending. If GitHub Actions left a run `queued` or `in_progress`, the timeout message says that Actions didn't finish it and names the run with its ID and link. It tells you to push a commit or to rerun the run once GitHub allows it. A gate job that failed only because jobs it needs stayed queued is incomplete CI, not a failure: the wait ends in **Needs attention** as an infrastructure failure that names the run and the jobs that didn't finish, and it starts no fix. While that run is still going, the wait stays pending, because the queued jobs can still start. usine matches that job by its Actions job ID, so a failed job with the same name in another workflow run, or a failed commit status on the head, still starts the fix loop. A failed job from an earlier attempt of a rerun that is still going keeps the wait pending. When a run is still going or checks are still pending at the deadline, the message also lists the pending jobs with their running times. A run that ran only in part waits while another workflow run on the head is still going, so a later failure in that run still starts the fix loop. At the deadline, the message names every workflow run that didn't run or finish in full.
  
  A run whose CI wait ended this way offers **Apply CI labels** in **Needs attention**. After CI on the same head passes, with every workflow run concluded in full, the action applies the wait's completion labels and marks the failure resolved. While CI on the head hasn't passed, or after the pull request closed without a merge, it applies nothing and shows why. The operator API exposes it as `POST /api/runs/{runId}/apply-ci-labels`, which answers `409` with `CiNotPassedError` until CI passes. When GitHub refuses the workflow-run read, such as on a private repository without **Actions: read-only**, the check state decides alone, as it does during the wait.
  
  `RunState.Failed` from `@usine/core/run/state` keeps the wait's handoff as `unfinishedCi`, and `operatorActions` reports `canApplyCiLabels`. `GitHubChecks.workflowRuns` from `@usine/github/checks` reports the runs that concluded `failure` or `cancelled` as `FailedWorkflowRun` records in `failed`, and lists the jobs of each run's latest attempt as `WorkflowJob` records in `jobs`. `CheckFailureEvidence` now lists `checks` as `FailedCheck` records with their `ActionsJobRef`, and `GitHubChecks.failedStatuses` reads the failed commit statuses on a head. `CiMonitor.applyLabelsAfterGreen` applies the labels, and `RunView.canApplyCiLabels` and `RunFailureNeed.unfinishedCiAttemptId` from `@usine/orchestrator/operator` expose the action.
- 324bfed: An attempt's channel no longer needs a Pi parent session to start. `Started.parentModel` is an `Option`: it names the selected Pi parent model, or is `None` for an attempt without a parent session, and a stored `Started` envelope without the key decodes as `None`. The durable relay sends `Started` once the attempt's task records `started` on its durable record, then the Worker notices kept before the start, then session events. A Pi-parent attempt sends the same envelopes in the same order as before. A `Started` without a model clears the attempt's recorded parent model, and the run page's attempt details show **No parent session**. In the operator API, the `parentModel` of a `Started` payload is `null` for an attempt without a parent session.
- 738c15c: Startup recovery stops tracking a finished attempt whose machine and checkout are both gone, so later starts skip it instead of visiting it at every start. `Executor.recover` and `StepExecutor.recover` now return `RecoveredLeftovers` from `@usine/core/attempt/salvage`: `gone` when neither the attempt's machine nor its checkout is left, otherwise `found`. When a recovery returns `gone` for a closed attempt, the engine sets its `leftoversDiscardedAt` after recording the attempt's comments, through the new `RunStore.discardClosedAttempt`. Open attempts and attempts whose recovery failed stay tracked. Startup logs one summary per configured worker with the attempts visited, kept, and discarded. The per-attempt lines "Resolved retained SSH machine for attempt recovery", "The Attempt's machine is gone", and "The Attempt's sandbox is gone" are now logged at debug level.
  
  The first preparation on a remote worker after a start no longer warns about the checkouts of attempts that are being reattached: the attempt that started the sweep, and each attempt whose parent task `isLive` reported live. The sweep logs the remaining paths under `attempts/` as one warning with their count, and the paths at debug level.

### Patch Changes

- 589ad7b: A CI wait that times out or ends with partly run CI records an `InfraFailure` whose `cause` holds the CI resolution, pull request number, and head, instead of a copy of the message. The `InfraFailure` reference now states that these CI failures aren't retried automatically.
- c60ec85: The Pi parent session is removed. Every attempt runs on the event-driven coordinator, and Pi remains a harness for children.
  
  - `@usine/durable` no longer depends on `@earendil-works/*` packages and drops the `./harness`, `./parent`, `./gateway`, and `./backup` exports. `layer` in `@usine/durable/live` provides `AttemptRuntime` from the coordinator with the SQLite attempt journal and takes no arguments. `layer` in `@usine/durable/testing` provides the coordinator on an in-memory attempt journal with stub children; `fauxParent`, `PARENT_MODEL`, `answer`, `delegate`, `ParentStep`, and `routedRuntimeLayer` are removed. `ParentReported` and `ParentFailed` are renamed `ReportRecorded` and `FailureRecorded`.
  - `@usine/core` removes `CoordinatorKind` and the `coordinator`, `parentModel`, and `parentEffort` fields of `RunSpec`. A stored `RunSpec` that has these keys still decodes. `Started.parentModel` and `Attempt.parentModel` stay for stored attempts; a new attempt has none.
  - `@usine/agents`: the `durable-coordination` capability and the `journaled` role persistence are removed, because no session runs inside the durable journal.
  - `@usine/engine` no longer writes a `Started` envelope's parent model to the attempt.
  - `usine up` no longer opens `.usine/durable.sqlite`, and `usine backup` and an upgrade rollback leave it unchanged. The file can be deleted. An open attempt that an earlier version started with a Pi parent isn't reattached: its checkout is salvaged, it fails as an infrastructure failure, and its run starts the next attempt on the coordinator.
  - The run page no longer shows **No parent session**. It still shows the parent model of an attempt that an earlier version started with one.
- eb60495: Startup recovery stops tracking a finished attempt whose checkout is gone from the long-lived machine of an SSH or exe.dev worker, so later starts skip it. Before, `recover` returned `found` whenever the worker's machine answered, and every start visited each attempt the worker ever ran. A machine created for one attempt still counts as a leftover until it is deleted. The per-worker summary "Startup checkout reconciliation finished on a Worker" now splits `kept` into `kept` (leftovers found or kept on the worker), `failed` (reconciliation failed), and `empty` (still tracked, with nothing left on the worker).
  
  On an SSH worker, that recovery also removes the attempt's saved connection record, even if another attempt's cleanup failed on the same machine, and logs that removal at Info. Each attempt that startup keeps tracking now logs why at Info.
- Updated dependencies [c99ca54]
- Updated dependencies [4289b0b]
- Updated dependencies [2cc7a34]
- Updated dependencies [f8f311c]
- Updated dependencies [2b3ac6b]
- Updated dependencies [095438d]
- Updated dependencies [6aa5e72]
- Updated dependencies [539349e]
- Updated dependencies [ef7e38b]
- Updated dependencies [fe7ceaa]
- Updated dependencies [beaf1bf]
- Updated dependencies [f898c14]
- Updated dependencies [bfa02ef]
- Updated dependencies [c8ea557]
- Updated dependencies [589ad7b]
- Updated dependencies [59274dc]
- Updated dependencies [e828b51]
- Updated dependencies [dead029]
- Updated dependencies [f600836]
- Updated dependencies [1195c25]
- Updated dependencies [34f71e5]
- Updated dependencies [dd2a806]
- Updated dependencies [d7e00bc]
- Updated dependencies [64afcbb]
- Updated dependencies [fd52df7]
- Updated dependencies [292f47d]
- Updated dependencies [e8003db]
- Updated dependencies [8b21328]
- Updated dependencies [650d14a]
- Updated dependencies [c0621d1]
- Updated dependencies [eb83984]
- Updated dependencies [cb70a0c]
- Updated dependencies [53d8927]
- Updated dependencies [c8241d7]
- Updated dependencies [93bb829]
- Updated dependencies [07b1f29]
- Updated dependencies [eb83984]
- Updated dependencies [2a76a52]
- Updated dependencies [360d371]
- Updated dependencies [2882f71]
- Updated dependencies [d10d1b2]
- Updated dependencies [1634d92]
- Updated dependencies [2d9ee2e]
- Updated dependencies [e740eff]
- Updated dependencies [c8a33e0]
- Updated dependencies [cfd02df]
- Updated dependencies [c60ec85]
- Updated dependencies [fa97db3]
- Updated dependencies [c7bd772]
- Updated dependencies [c7f39bc]
- Updated dependencies [324bfed]
- Updated dependencies [738c15c]
- Updated dependencies [1eddd3d]
- Updated dependencies [1b04776]
- Updated dependencies [7bc55d5]
- Updated dependencies [4aebd77]
- Updated dependencies [33bab87]
- Updated dependencies [ce404bf]
  - @usine/core@0.8.0

## 0.7.0

### Minor Changes

- 6e60662: Brand Schema records and errors so TypeScript callers construct or decode validated values. Compose decoding with Effects and report invalid input through existing operation error channels. Keep formatting helpers pure and treat internal encoding failures as defects. Configuration and HTTP JSON formats remain unchanged.
- 25728fa: Allow a boolean CEL condition to require approval per run. Save and display the
  approval decision, require approval when evaluation fails, and validate conditions
  in the loop editor and configuration API.
- a1c0d36: Add durable CI waits for developer and fix loops. Agents can end after pushing, freeing their worker slot while usine observes checks on the recorded head. Green applies recorded labels, red starts a budgeted fix loop with failure diagnostics, and silent checks time out into Needs attention. The run page and board link to the waiting PR's checks.
- 8d28709: Expose operations without arguments as Effect values in engine, GitHub App, and attachment services. Run them with `yield* service.operation`. Backup operations require `FileSystem` and `Path` from the application's platform layer.
  
  Use schema-backed errors and schema predicates, preserve typed failures during selective recovery, and compose services in their owning scopes. Sandbox errors expose `sandbox` in TypeScript while preserving the JSON `name` field.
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
- acbf702: Compress ended attempts' SQLite transcripts in background segments while preserving transcript reads, pagination, and late messages. Report sealing failures with attempt diagnostics and skip malformed rows until restart. Require the transcript codec explicitly in SQLite compositions. Create compact runtime backups that omit freed database pages and sync them to disk before reporting success.
- 69ba086: Collect typed JSON step outputs from attempt checkouts, preserve them across restarts, and store gzip bodies separately from run results. Run evidence includes output refs. Output collection enforces file-size, count, envelope, and pinned-commit limits, and excludes `.usine/` from commits and salvage.
- 81330c9: Show whole pull request and recorded attempt changes on task pages with collapsed file diffs, change counts, and CI and review state. Add a project-scoped files API and commit-based caching, with explicit reporting for missing and truncated GitHub patches.
  
  Keep recorded attempt changes available after failed or canceled CI waits, including when a later retry succeeds.
  
  Backfill older comparisons only when their producing attempt is identifiable, and let each attempt's completion replace an existing backfilled result.
  
  Classify generated files by path to avoid marking hand-written files whose patches mention generated-file markers.
- 0e34ec1: Add `outcome_labels` to require a GitHub verdict before an agent completion succeeds, with a fresh labels-only read and a visible failure when the verdict is missing. Retry failed verification reads twice; if verification remains unavailable, require operator attention without rerunning the agent.

### Patch Changes

- e0cedc8: Classify pending CI deadlines as infrastructure failures and report running jobs with elapsed times and previous successful durations when available. Bound diagnostic reads so a stalled request cannot prevent timeout settlement.
- b7ff637: Report Claude Code subscription allowance windows for the Claude plan pool. Five-hour and seven-day utilization reports update pool health and Needs attention warnings, preserving the latest observation of the other window across children and attempts. API-key sessions do not update Claude plan windows.
- 01467e3: Reduce overview responses with compact board run summaries and a bounded recent run list. Preserve all board cards, task totals, and Needs attention entries. Load complete board run history when its menu opens.
  
  Read polling metadata without prompts, results, or comments. Select current board runs with SQL windows and aggregate historical counts, timing, and loop states in storage.
- e007d09: Use explicit finite number schemas for numeric fields and update the operator API schema. Apply Effect's safe rewrites for schema construction, decoding, and layer composition.
- 2482038: Speed up run history, board reads, and CI wait reconciliation with runtime store indexes.
- 82b55aa: Show a dismissed cycle-budget entry again when a later event is blocked on the same item, and display the most recently blocked loop. Preserve dismissals during repeated polling of the same blocked events and keep the ask's reset identity unchanged.
  
  Add `CycleBudgetBlock`, `CycleBudgetAsk.blocks`, `recordBlock`, and `blockedLoop` to record the latest refused event per loop. Older asks decode with an empty block list.
- 9786f67: An attempt whose CI pull request can't be verified now fails with the reason in its message. A handed-off head that differs from the checkout, a pull request that origin doesn't have or that comes from another repository, and a branch that isn't at the pushed head are agent failures. A GitHub read that still fails is a retryable infrastructure failure.
  
  The pull request read during harvesting retries twice, on the same schedule as the GitHub polling reads, and logs the branch's commit on origin against the pull request's head on GitHub.
  
  A loop with a CI policy whose agent ends without a handoff now verifies the open pull request of the checkout's branch on origin and uses branches on origin at HEAD for detached checkouts. When only pull request refs match, it uses GitHub's commit-to-pull-request index. An unchanged detached checkout from a branch or tag revision fails as an agent failure instead of waiting on an unrelated pull request.
  
  For a detached fixed-commit checkout, indexed pull requests from a fork now fail with `RepositoryMismatch`. When an origin branch matches the detached HEAD but has no open pull request, verification fails with `PullRequestNotFound` even if a matching pull request ref is also on origin. The commit index is queried only when no origin branch matches.
  
  A plain success whose GitHub or git verification read fails now records an `InfraFailure` instead of an `AgentFailure`. This includes persistent authorization failures such as HTTP 403, so the attempt can run up to three times. A local branch pushed under a different remote name fails with `BranchNotAtHead`; an explicit handoff verifies the pull request's source branch independently of the local branch name.
- 7e5bb5b: Record accepted CI fixes as neutral handoffs with links to the continuing run. Keep source runs out of failure statistics and Needs attention when a fix run continues the work. Task lists and board cards show the fix run's status. Unavailable fix loops, refused events, exhausted budgets, and CI timeouts still require attention.
  
  Preserve pending completion actions across CI fix runs and apply them with the final successful head’s actions.
- f632c1b: Verify a loop's outcome labels from the run's label events on GitHub. An outcome label added during the run counts across retries even if another loop removed it before the attempt settled, and a label left from an earlier run doesn't count. usine checks the item's current labels only when it can't read the label events.
  
  Retry outcome label reads after timeouts, transport failures, server errors, and other failures except definite refusals or a missing item. Verify each completion once, skip the check when the run doesn't record the success, and keep a rejected report's message and facts on the failed attempt.
  
  `CompletionCheck` moves to `@usine/engine/completion-check` and becomes a required service with a `verify` method. Hosts that don't verify outcome labels provide `CompletionCheck.unverified`.
- d740598: Forward parent steers to the single live child and record the receiving child in delivery receipts. Require a separate parent turn when a steer cannot be delivered, including after a restart. Withdraw unread guidance on interruption and keep the parent paused until new guidance or release. Show forwarding, parent delivery, and unread steers in the run transcript.
- 973b47b: Serve the version endpoint before startup recovery so instances with long attempt histories pass upgrade health checks. Cache SSH checkout listings per connection, avoid connection records for finished attempts without checkouts, and log reconciliation progress at Info.
- 5796627: Verify explicit CI handoffs against the pushed origin branch when GitHub's pull request head is stale. Keep CI pending until the PR head catches up, and classify unverified handoffs as retryable infrastructure failures.
- 4d60236: Record kernel task names and host PIDs for processes killed by attempt container memory limits. Show available process details and missing-detail counts below attempt outcomes, and report memory kills and repeated kills beside first-time-right statistics. Older records retain their kill counts with empty process lists.
  
  Serialize the repository check and build tasks to fit the worker memory limit, matching the existing test command. Document gate memory requirements and host kernel-log permissions.
- d0900a3: Log routine pool reset scheduling decisions at Debug to keep transcript appends quiet at the default log level. Keep reset deadline notifications at Info.
- 6e725ad: Centralize SQLite query expressions and add reusable persistence contract tests for adapter implementations. Existing storage behavior and migrations remain unchanged.
- 87aeb52: Log per-report session usage and pool rate-limit projection updates at Debug to reduce Info log volume.
- 45bb9cb: Keep worker slots free while an idle upgrade defers new attempts. Show the requested version on deferred runs and worker rows, and report prolonged waits in Needs attention. Cancel a pending upgrade from Settings or with `DELETE /api/upgrade` to resume attempts without restarting.
- d5fb58b: Replay blocked CI fix events after a cycle-budget reset without requiring a trigger label. Recheck the recorded PR head before admission and preserve failure diagnostics and completion actions across restarts. Keep paused fixes queued until their loop resumes.
- d0900a3: Restore pool reset notifications from persisted reports after restart. Refresh task details and history menus when any linked item changes.
- de42ea4: Run standalone SQLite reads on a read-only worker connection so long queries permit transcript appends and HTTP responses to continue. Preserve main-connection transactions and reserved operations, and report p99 and maximum event-loop delay every minute while the server runs.
  
  Recover from read worker failures by routing later reads to the main connection, restarting the worker with bounded backoff, and reporting its state through `/api/health`.
  
  Read run summaries, their attempts, evidence, and board history aggregates in scoped read-only worker snapshots. Preserve consistent lifecycle states during concurrent completion and retries while transcript appends and HTTP responses continue. Roll back interrupted snapshots; use the main connection during worker recovery and within write transactions.
- e3cddea: Release completed API response bodies retained by SQLite's prepared-statement cache. Preserve SQL trace relationships while preventing cached lookup fibers from retaining request spans.
- 8412ddc: Use Effect services for platform operations and deterministic service keys. Report worker JSON encoding failures as defects and preserve synchronous formatting and validation boundaries. Gateway composition supplies Crypto for auth-file names. Check all configured Effect diagnostics directly with the patched compiler.
- d0900a3: Refresh open task details and history when newly linked items change task membership or cycle-budget asks change attention state.
- fbd379a: Read transcript usage and pool limits from summaries updated atomically on append, and index worker and session-state reads. Backfill existing transcripts during startup without rebuilding the transcript table.
- d0900a3: Publish web change notices after committed writes. Idle connections send heartbeats without rebuilding overview, desk, or configuration projections. Filter live notices and bounded replay by project access.
  
  Refresh open statistics at UTC midnight as rolling windows advance.
- Updated dependencies [6a1cf79]
- Updated dependencies [e0cedc8]
- Updated dependencies [6e60662]
- Updated dependencies [01467e3]
- Updated dependencies [a1c0d36]
- Updated dependencies [e007d09]
- Updated dependencies [9290433]
- Updated dependencies [1c981c9]
- Updated dependencies [82b55aa]
- Updated dependencies [9786f67]
- Updated dependencies [7e5bb5b]
- Updated dependencies [d740598]
- Updated dependencies [bb96f16]
- Updated dependencies [4f87593]
- Updated dependencies [77ede43]
- Updated dependencies [6316707]
- Updated dependencies [5796627]
- Updated dependencies [4d60236]
- Updated dependencies [9476883]
- Updated dependencies [10154eb]
- Updated dependencies [7c58461]
- Updated dependencies [1948b10]
- Updated dependencies [9cf0b5e]
- Updated dependencies [9e30c8c]
- Updated dependencies [69ba086]
- Updated dependencies [8412ddc]
- Updated dependencies [d0900a3]
- Updated dependencies [81330c9]
- Updated dependencies [0e34ec1]
- Updated dependencies [d0900a3]
  - @usine/core@0.7.0

## 0.6.0

### Minor Changes

- 9e14070: Store authored configuration in the runtime database with atomic revisions, validation, and live updates. Import the instance folder once, and add `usine config export`, `import`, `edit`, and `log` for running and stopped instances. Reject stale edits and invalid imports without saving a revision.
  
  Share the runtime database connection between the engine and configuration store.
- 6d7f66f: Require a member session or instance token for operator API requests, including requests from loopback. Add GitHub browser and device sign-in, one-time setup links, local admin tokens, member management, token revocation, and browser CSRF checks. Attribute operator actions and configuration revisions to the signed-in member. Convert stored GitHub ask approvals to the UI channel while preserving their approvers.
  
  Existing instances must configure GitHub App user authorization to use GitHub sign-in. Run `usine sign-in-link` on the instance machine for access before those settings are configured.
  
  Keep the version health endpoint public so existing upgrade helpers can verify the first release with member authentication.
- 7bf348a: Add projects with ordered repository membership, shared lanes, and project-owned loops. Scope trigger execution to each project and expose projects through configuration and operator APIs.
  
  Migrate existing configuration and runtime loop references together, preserving runs, pauses, suppression, cycle budgets, and attention acknowledgements. Export version 2 project folders, accept legacy imports, and keep unique short loop names and single-repository editors working.
- e13fcb6: Prune attention acknowledgements when overview entries disappear or change revision. Preserve current dismissals and Undo while removing obsolete records for repeated schedule failures and changing worker attempt counts.
- d903ac6: Add Dismiss and Undo to Needs attention. Dismissals persist with the operator and time, exclude matching entries from attention counts and badges, and show under Dismissed on the overview. Changed entries appear again. Dismissing preserves run actions and cycle budgets.
- f54b3bd: Show Needs attention warnings when a pool's latest reported rate window reaches 80% and has a future reset. Include the recorded login, percentage, and reset time, with Dismiss and Undo. Clear warnings when a newer report recovers or the window resets, independently of scheduling.
  
  Expose the latest stored snapshot per pool through `RunReader.latestPoolRateLimits()`, with a partial index on the existing transcript table.

### Patch Changes

- dd88a31: Document the engine public API, including stored records, service operations, and database layers.
- e3202dc: Rename the member approval migration and update existing SQLite migration ledgers without applying it again.
- 9ea42f2: Block new attempts across all loops on an item before requesting a parent stop. Keep the block until the stop succeeds, recheck it after a worker slot becomes available, and show stops from other loops in the overview and run detail.
- 0f4d653: Report an HTTP 403 on the executor's salvage push as a `GitHubPushFailure` with the repository, refused ref, GitHub's stderr message, and the single-repository installation token scope. The run page and Needs attention show the failure while the checkout remains available for salvage recovery. The failure does not retry the attempt automatically, and a later successful salvage preserves its failure history.
  
  `SalvageRetained.pushFailure` records the typed failure. Older salvage records decode this field as `None`. Canceled attempts remain canceled, and questions and blockers retain item suppression.
- 52c76fa: Show workers with three consecutive unanswered probes in Needs attention, with the last answer time and links to affected runs. Keep worker status visible beyond recent transcript pages, clear recovered workers even after an orchestrator restart, and recheck memory on slot reductions during reload.
  
  Distinguish a worker's first confirmed answer from outage recovery in the transcript and its checkpoints.
- 460d50b: Retry temporary model provider capacity refusals automatically, with a delay and the existing three-attempt cap. Retries resume from salvaged work; the run page shows the provider message and the next attempt time. The retry deadline survives orchestrator restarts and cancellation stops the wait.
  
  Add typed capacity failures, child reports, and provider retry starts. Codex and Claude use structured overload codes where available, while message-only errors recognize capacity refusals, HTTP 529, and HTTP 503 with a retry hint. Other task failures retain their existing behavior.
- Updated dependencies [d1fd769]
- Updated dependencies [6541e90]
- Updated dependencies [6d7f66f]
- Updated dependencies [7bf348a]
- Updated dependencies [a22dc8e]
- Updated dependencies [56d4c04]
- Updated dependencies [f54b3bd]
- Updated dependencies [0f4d653]
- Updated dependencies [52c76fa]
- Updated dependencies [460d50b]
- Updated dependencies [4f37e20]
  - @usine/core@0.6.0

## 0.5.0

### Minor Changes

- 8ea9f5b: The run page shows how many processes the kernel killed for memory in an attempt's containers on an SSH worker, and separately gives the memory limit of the last container with recorded kills, under the attempt's outcome (#600). Before, a command that needed more than `memory_mib`, such as Chromium or Vitest during `pnpm test`, was killed while the container kept running, and only the agent saw it.
  
  - Before the release removes an attempt's container, it reads the `oom_kill` count of the container's cgroup from `/sys/fs/cgroup/memory.events`, and counts one more for each start after the kernel killed the container's init, since a start gives the container a new cgroup. A count above zero is recorded through `Sink.outOfMemory` with the container's ID, and a warning logs it as `The kernel killed processes in the container for memory`. A reattachment runs the attempt in a new container, whose kills add to those of the earlier container. A count that can't be read or recorded is logged and doesn't stop the removal.
  - `@usine/core/attempt` exports `OutOfMemoryKills`, with `kills` and `memoryMib`, `ContainerOutOfMemoryKills`, which adds the `container` ID, `totalOutOfMemoryKills`, and `Attempt.outOfMemory`. `@usine/core/worker` exports `ContainerId`. `AttemptChannel.Sink` has `outOfMemory`, which takes one container's kills.
  - `RunStore.recordOutOfMemory` stores each container's kills in the new `out_of_memory_json` column of `usine_attempts`, and replaces the count of a container recorded before. `Attempt.outOfMemory` and `AttemptView.outOfMemory` add up the kills of the attempt's containers, with the memory limit of the last one, or return none and null.
- 80f2eb6: **Discard leftovers** removes the Codex homes of the discarded attempts from an SSH worker that `usine.yaml` no longer declares. `StepExecutor` has a new required member, `discard(worker, attempts)`, which `RunEngine.discardLeftovers` runs after it stops tracking the attempts, and which never fails. The checkouts stay for the operator to remove.
  
  The SSH executor records how to reach each long-lived worker's machine when it adds the worker, in the new `SshExecutorOptions.workerRecordsDirectory`: its destination, port, identity file, and root, without secrets. `sshWorkerRecordsFor(directory)` from `@usine/executor/ssh` returns `discard`, which reads that record and removes `<root>/workers/<name>/codex/<attempt>` for each attempt over SSH. Without a record, or if the machine can't be reached, it logs that and removes nothing. The orchestrator records SSH workers in `.usine/ssh-workers/` in the instance directory and passes that `discard` to `StepExecutor` with every executor kind, so a discard still works after `usine.yaml` replaces the SSH workers with workers of another kind.
- 9c7ea97: Requires `effect` 4.0.6 instead of 4.0.0-rc.111, and depends on `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/sql-sqlite-node` 4.0.6 and on `drizzle-orm` 1.0.0-rc.5, whose Effect integration imports `effect/sql` ([#494](https://github.com/basaltbytes/usine/issues/494)).
  
  When `.usine/runtime.sqlite` can't be opened, the layers of `@usine/engine/local-sqlite` fail with `EnginePersistenceError`, such as `open local database`, and `backup` fails with a `RuntimeStoreBackupError` whose `operation` is `open`. Before, they died with SQLite's error.
- ac701f0: A free worker slot goes to the waiting run furthest along the pipeline, not to the run whose event arrived first. Before, later stages such as review and finish waited behind every queued first-stage run when the worker was full.
  
  The scheduler ranks waiting runs with `leaseOrder` (`packages/orchestrator/src/lease-order.ts`): a reservation that names a worker, then a run of a loop with `priority`, higher first, then a run by the lane its trigger matched, later lane first, then any other run. Event order ranks runs at the same position. The lane is the first lane in the repository's `lanes` with a label of the item in the run's event, which is the lane the board keeps a running card in. Each lease logs `Worker slot leased in lease order` with the run, the loop, `positionSource`, `position`, and `passed`.
  
  `@usine/config/loop` adds `LoopPriority` and `LoopFile.priority`, parsed from the optional `priority` key of a loop file, a positive integer.
  
  `StepExecutor.reserve` takes the run ID as its first argument.
  
  `WorkerStatus.queue` lists the waiting runs in lease order (`QueuedRun`). `QueuedForWorkerView` adds `ahead`, the number of runs before the run in the queue, or null if the scheduler doesn't queue it. The Overview shows it as `Waiting for a free worker slot, behind 2 runs`.
- 6388474: Record the time and configured operator of each failure resolution. Include resolutions in the failure-to-answer median, with separate retry and resolution figures, and refresh cached statistics after resolution. Preserve the first resolution across repeated requests and later retries.

### Patch Changes

- 1f7b315: Change the license from MIT to AGPL-3.0-only. Versions published before this one stay under MIT.
- ceba675: Show the saved harness and model used by Retry and flag agent definition changes in run details. Edit and retry uses the current loaded definition, including when the task and agent name stay the same. Reject cancellation of failed and succeeded runs with a clear error while preserving repeated cancellation of canceled runs.
- 392e165: Needs attention no longer lists entries about an issue that is closed or a pull request that is closed or merged. Each poll closes the item's cycle-budget ask with the reason `ItemClosed` and records it in the new `usine_cycle_ask_closures` table. The closure isn't a reset: the item keeps its generation and reservations, so a reopened item at its limit asks again. A failed run on such an item keeps `canResolveFailure` but isn't listed, and its drawer says `Issue closed`, `Pull request closed`, or `Pull request merged`.
  
  Adds `CycleBudgets.close` and `CycleBudgetAskCloseReason` to `@usine/engine/cycle-budget`, `ItemProjectionReader.get` to `@usine/engine/item-projection`, `RunDetailView.settledItemState` to `@usine/orchestrator/operator`, and `SettledItemState` to `@usine/config/board`.
- bf21f9c: Fixes a failed attempt that gave up its worker slot when usine couldn't confirm that its parent task stopped, so another attempt, such as the run's automatic retry, could start in that slot beside the task. Before it closes a failed attempt, the engine now confirms the stop through `StepExecutor.interrupt`. If the stop isn't confirmed, the attempt keeps the slot and is listed in `UnconfirmedStops` and **Needs attention**, as after a cancel, until a reconcile confirms the stop.
- cd25ce0: The operator API adds `GET /api/statistics?window=7d|30d|all` (30 days by default), which computes from the stored runs, their usage, and the stored items how the factory ran in the window: closed runs by outcome, loop, agent, and harness, model, and effort; run and attempt time with median and 90th percentile beside the mean; tokens per pool and the cost of priced runs; runs closed per day; first-pass merges and lead time to merge; queue wait, attempts per run, and slot use per worker; and Needs attention entries with their waits. `RunReader.closedSince` reads the runs closed since a time.
  
  The overview ends with a Statistics section that shows these as figures and charts, with a switch between 7 days, 30 days, and all runs.
- 4c63872: When a run's fiber stops on an engine failure, `The Run's fiber stopped on an engine failure` is now logged inside the run's `RunDriver.drive` span, so it appears as a span event in the run's trace, and the span ends with the failure. Before, the line was logged under the `RunDriver.launch` span, which had already ended.
- fdbad56: The salvage commit leaves out the `.pnpm-store`, `node_modules`, and `.turbo` directories at any depth, even if the agent staged them, as well as what Git ignores. It also leaves out each file larger than GitHub's 100 MiB limit. Before, `git add --all` staged pnpm's store when pnpm created it in the checkout, which it does when its default store is on another filesystem, as in an SSH worker's container. GitHub then refused the push for its files over 100 MB, so the salvage kept the checkout and pushed nothing (#581). A checkout whose only changes are in those directories now has nothing to salvage. A salvage that leaves out a file over the size limit pushes the rest and records `PartlyPushed`, with a message that names the files and their sizes, so the worktree that has their only copy stays on the worker.
  
  `@usine/core/attempt/salvage` adds `SalvagePartlyPushed` to `AttemptSalvage`, with the salvage `ref`, the pushed `commit`, the worktree's `path`, and a `message` that names the files left out. The engine resumes the run's next attempt from its `ref` and `commit`, as it does from a `Pushed` salvage. The executors keep its worktree, provisioned machine, or Cloudflare sandbox, as they do for a `Retained` one. The run drawer shows the pushed ref and commit, the worktree's path, and the files left out.
- fdbad56: A salvage push that GitHub refuses for a file over its size limit (`GH001`) is now recorded as `Rejected`, and startup recovery doesn't push the same commit again. Before, the salvage recorded it as `Retained`, and every startup pushed the checkout again before the HTTP server listened, about a minute each time, and GitHub refused it each time (#581).
  
  `@usine/core/attempt/salvage` adds `SalvageRejected` to `AttemptSalvage`, with the worktree's `path`, the refused `commit`, and the remote's `message`. `AttemptRecovery` requires `rejected`, the attempt's recorded `SalvageRejected` or `None`, and the engine's salvage candidates fill it from the stored salvage. The executors keep the worktree, the provisioned machine, or the Cloudflare sandbox of a `Rejected` salvage as they do for a `Retained` one. Recovery records the same `Rejected` salvage while the checkout's head is the refused commit, and salvages and pushes again once the checkout changes. A recovery that can't inspect the checkout, or can't commit its changes on top of the refused commit, also records the same `Rejected` salvage instead of `Retained`, so that a later startup doesn't push the refused commit again. The run drawer shows the rejected work's path and GitHub's message.
- 9782e74: An SSH worker can set `provisioner` instead of `destination` in `usine.yaml` to create a machine for each attempt, a Hetzner Cloud server from a snapshot or a Boat sandbox, and delete it after the attempt. A failed creation isn't an attempt failure: the run keeps its place in the queue, and the worker pauses its creations with a backoff. Preflight checks the provider's token and resources without creating a machine, and refuses a harness without a credential outside the machine: the gateway's, or an API key from `provisioner.api_keys`: `anthropic` for Claude Code, `openai` for Codex. The executor connects to each machine only with a host key known before the first connection: one it generates and sets through a Hetzner server's user data, or the one that Boat's API returns. The other checks run on the worker's first machine each day. `infra/hetzner/snapshot.sh` builds the Hetzner snapshot.
- a55ab58: Each run is now a trace of its own: its root span, `RunDriver.drive`, links to the span that launched the run, such as a poll cycle or an approval request. The **Settings** configuration page shows the `tracing` block, and a reload refused for a changed `tracing` block links to it. A malformed `OTEL_RESOURCE_ATTRIBUTES` now stops `usine up` with a message that names the key, instead of crashing it. The web UI no longer sends trace headers.
- e5d9dcb: Fixes two cases where usine acted as if an attempt's parent task had stopped when it couldn't confirm the stop. The executor salvaged and removed the attempt's worktree under a parent task that could still run, and the run's retry, or the next run of the loop on the item, could start on another slot or worker beside it.
  
  While a stop is unconfirmed, the executor now keeps the worktree without salvage, and the next confirmed stop salvages and removes it. No run of the loop starts an attempt on the item until a reconcile confirms the stop. The run page and the item's stalled entry on **Overview** show **Waiting for attempt \<n\> to stop on \<worker\>**, and the **Needs attention** entry says that no new attempt starts on the item.
  
  `StepExecutor.interrupt` and `Executor.cancel` take a `StopReason` (`cancel`, `failed`, or `startup`, from `@usine/core/attempt`), which the executor logs. `UnconfirmedStop` records the run's loop and item and the reason, `RunDetailView.unconfirmedStop` names the attempt that an open run waits for, and the desk's stall reasons gain `WaitingForStopView`.
- a5ed825: Fixes a canceled attempt that gave up its worker slot when usine couldn't confirm that its parent task stopped, so another attempt could start on that worker beside the task. The attempt now keeps its run's slot, also after its execution acquired the checkout and without a restart. Each reconcile retries the stop and frees the slot once the stop succeeds. After a restart, startup still occupies a slot for each closed attempt whose stop it can't confirm.
  
  `RunEngine.cancel` moves the slot of the run's fiber to the attempt before it stops the parent task. `UnconfirmedStops` in `@usine/engine/engine` lists the attempts whose stop the engine retries, and `UnconfirmedStops.empty` lists none; `OperatorObservation` requires it. **Needs attention** shows each attempt as an `UnconfirmedStopNeed`, **\<loop\>: parent task not stopped**.
- Updated dependencies [1f7b315]
- Updated dependencies [8ea9f5b]
- Updated dependencies [d819599]
- Updated dependencies [b3e696a]
- Updated dependencies [4942c44]
- Updated dependencies [80f2eb6]
- Updated dependencies [3d54b01]
- Updated dependencies [9be864d]
- Updated dependencies [b2df567]
- Updated dependencies [9c7ea97]
- Updated dependencies [6388474]
- Updated dependencies [fdbad56]
- Updated dependencies [fdbad56]
- Updated dependencies [2183c07]
- Updated dependencies [9782e74]
- Updated dependencies [e5d9dcb]
  - @usine/core@0.5.0

## 0.4.0

### Minor Changes

- 0275eff: Adds attempt end times: `Attempt.endedAt` in `@usine/core`, an `ended_at` column in `usine_attempts`, and `AttemptView.endedAt` in `@usine/orchestrator/operator`. Attempts that ended before this change have no end time.
  
  The board shows each lane's labels, in their GitHub colors, and item states under its name. A card shows a run only while the run is open or failed and unresolved, with the time since the run opened, its current attempt started, or it failed, and the card menu lists only the actions that apply.
- d039c91: The engine drives runs instead of an Effect workflow: each open run has one fiber in the orchestrator, and usine's run tables are the only durable state. Approval, retry, cancel, supersede, and revoke behave as before.
  
  On the next start after the upgrade, the orchestrator drops `usine_workflow_commands`, `cluster_messages`, `cluster_replies`, and `cluster_migrations` from `.usine/runtime.sqlite`. A run that was running at shutdown goes through normal startup recovery, and run ids keep their values. `layerWithDatabase` takes a layer that provides only `RunDatabase`; the deployment still provides `Crypto`, which hashes dedup keys into run ids.
- 81c048b: `StepExecutor.execute` takes an `ExecutionSink`: the attempt's channel sink and `checkoutAcquired`, which the executor runs once preparation acquires the checkout. Until then, the engine reconciles a checkout that a restart kept for reattachment: canceling the run records the salvage and removes the checkout, and a failed reattachment reconciles it before the failure is recorded.
- af28e0e: An attempt that fails or is canceled records the comments and reviews it posted on its run's item, and the task page lists them for every ended attempt.
  
  Adds `Attempt.comments` and `AttemptChannel.Sink.comments` to `@usine/core`, `harvestPostedComments` to `@usine/core/step/harvest`, and `RunStore.recordComments` with a `comments_json` column in `usine_attempts` to `@usine/engine`. `TaskView.comments` in `@usine/orchestrator` includes these comments, newest first.
- 7db1cae: Fixes an orchestrator restart running the agent again when the attempt's parent had finished but the engine hadn't recorded the outcome. The engine finishes the open attempt with its stored result or failure, and fails it as interrupted only if nothing was stored.
  
  Adds `AttemptRuntime.finished`, `AttemptRuntime.recordResult`, `Executor.outcome`, and `StepExecutor.outcome`, and `Executor.isLive` is true for an attempt whose parent succeeded before its checkout was harvested. In `@usine/durable/testing`, a `StubStorage` task's `state` is a tagged value: `live`, `finished` with `report` and `result`, or `canceled`.
- ebfb373: A deleted or transferred issue that the queued-event recheck finds missing leaves the board's open lanes. `TriggerCondition.recheck` replaces `TriggerCondition.holds` and returns a `TriggerRecheck` from `@usine/engine/trigger-condition`: `matches`, `no-longer-matches`, or `item-gone`.
  
  For the last two, the engine revokes the item's queued events, and for `item-gone` it also calls `ItemProjectionWriter.markGone`. An adapter that can't tell returns `matches`, as it returned `true` before.
- af28e0e: `RunReader.closed({ limit })` returns the `limit` most recently closed runs, newest first, regardless of when they opened. The overview's **Last outcomes** uses it, so it lists a run that opened long ago and closed recently.
- 91e2b70: A loop file can set `permissions: read` to give its attempts a GitHub token that can't push (ADR 0011, amendment of 2026-10-19). The default, `write`, keeps the current token, and a `read` token keeps `pull_requests: write` and `issues: write`, so review loops still post.
  
  Adds `LoopPermissions` to `@usine/core/loop`, `LoopFile.permissions` to `@usine/config/loop`, and a permission level to `GitHubApp.workerToken`, `CheckoutRequest`, `CredentialProvider.issue`, and the engine's run records; a migration adds `permissions` to `usine_trigger_events`, with `write` for existing events. An exe.dev worker refuses `read` attempts with a `credentials` `WorkerCapabilityError`, a `read` checkout gets a pre-push hook that explains the refusal, and a failed `read` attempt is removed without salvage.
- 75a4fcf: The web UI opens on the desk instead of the Projects list. The desk shows **Needs you**, **Running now** (attempts in flight, with connectivity warnings), **Not moving** (matched items with no running attempt, each with the reason and the action that moves it again), **Last outcomes** (the 10 most recently closed runs), and each worker's slots and last preflight; the sidebar lists projects under a Desk entry.
  
  Adds `RunReader.sightings` (`LoopSighting`), `OperatorObservation.desk` (`DeskView`), the `LoopMatches` service, `PollCycle.repositoryPolls`, and `GET /api/desk`, which also responds in setup mode. A not-moving item has one reason: `AwaitingApproval`, `SuppressedForOperator`, `CycleBudgetUsedUp`, `RunFailed`, `ClosedUnchanged`, `LoopPaused`, `QueuedForWorker`, or `AwaitingPoll`. `OperatorObservation.layer` requires `ExpressionEngine` and `WorkerStatus`, and `WorkerStatus.idle` serves a process that runs no attempts.
- 01306e6: `harvestFacts` and `harvestPostedComments` leave out a comment or review that could belong to another attempt: one posted while another attempt of the same agent was open on the item, one posted after the attempt's window ended, or one created before the checkout was prepared and edited since. The harvest summary counts these as `ambiguous`, `outside`, and `edited`.
  
  `@usine/core/attempt` exports `AttemptWindow`, `windowOf`, `windowHolds`, `windowsOverlap`, and `AttemptWindows`. The harvest functions take `windows`, an `AttemptWindowsRead`, and `harvestFacts` fails with a `HarvestError` at the new `windows` stage if the read fails; `AttemptChannel.Sink` and `RecoverySink` add `windows`, which the engine reads with `RunStore.attemptWindows`.
- 99164fa: The local worker runs its Pi parent in the orchestrator as a durable task, and a live attempt reattaches after an orchestrator restart instead of failing.
  
  `@usine/executor/local` requires an `AttemptRuntime`, drops `LocalExecutorOptions.runHost`, probes harnesses with `@usine/agents/preflight` (override with `harnessReadiness`), and passes the parent task only the attempt's allowlisted environment. Adds `Executor.isLive`, `CheckoutRequest.reattach`, `StepExecutor.isLive`, `StepExecution.reattach`, `AttemptRecovery.open`, and `@usine/core/step/harvest`; `RunStore.beginAttempt` takes the run's live attempt id and can reattach it without spending a retry. The orchestrator's local `layer` requires the `AttemptRuntime`, and `runtimeLayer` provides `@usine/durable/live` on the instance directory.
- b601259: After an orchestrator restart, a reattached attempt's runaway guard resumes from its recorded totals instead of starting over, and sends each 80% warning at most once per attempt. If the guard can't read the transcript or unsupervised time, it cancels the parent task, records the salvage, and fails the attempt with an `InfraFailure`.
  
  Adds `AttemptChannel.Sink.transcript` to `@usine/core`, which the engine reads from the run tables, and `AttemptRuntime.recordUnsupervised`, `AttemptRuntime.unsupervised`, `AttemptRuntime.attached`, and `StubStorage.unsupervised` to `@usine/durable`. A wall-clock guard records its unsupervised time every 30 seconds, so a crash loses at most 30 seconds, and the wall clock starts once the launch registers the attempt's session.
- 3088f0e: Before a queued event opens a run, the engine rechecks whether the loop's trigger still matches the item through the new `TriggerCondition` port (`@usine/engine/trigger-condition`), which `layerWithDatabase` and the local SQLite layer require. An event that no longer matches is revoked, and a check that can't complete opens the run as before.
  
  The orchestrator rechecks against a fresh GitHub snapshot, so a run that pushes a commit and then swaps its trigger labels no longer starts a second run.
- 2fc760a: Renames the item-level hold to suppression, so hold means only the session hold. In `@usine/engine/engine`, the `Held` submission result becomes `Suppressed`, and in `@usine/engine/run-reader`, `LoopSighting.heldBy` becomes `suppressedBy`. In `@usine/orchestrator/operator`, `HeldForOperatorView` becomes `SuppressedForOperatorView`, whose tag is `SuppressedForOperator`. A migration renames the `usine_loop_items` columns `held_by_run_id` and `held_event_id` to `suppressed_by_run_id` and `suppressed_event_id` and keeps their values.
- 3f13b80: `StepExecutor.reserve` takes `worker: Option<WorkerName>`. With a worker, the lease comes only from that worker, and the scheduler serves the reservation before unnamed ones without blocking runs that another worker can take.
  
  `StepExecutor` adds `occupy(worker)`, which takes a slot at once for an attempt already running on the worker, even beyond `max_concurrent_attempts`, and logs a warning in that case.
- 42720dd: Operators can mark a failed run's latest failure resolved, clearing its attention flags but keeping its outcome, transcript, and retry controls. Later failures flag it again; stale requests are rejected.
- cba7d35: Operators can run a succeeded or canceled run again. `RunEngine.runAgain` takes a `RunAgainRequest` and records a new event for the run's item state with the dedup key `["operator-run-again", n, <trigger dedup key>]`; it returns `Claimed` or `CycleBlocked`, and fails for a run in another state or while another run of the loop is open on the item.
  
  Adds `canRunAgain` to `RunState.operatorActions`, `RunAgain` to `@usine/core/run/again`, the `usine_run_again_events` table, `runAgain` to `RunSnapshot`, `RunSummary`, and `RunView`, `Operator.runAgain` with the new `LoopNotFoundError`, and `POST /api/runs/:runId/run-again`. The drawer and run page offer **Run again** and **Edit and run again** on succeeded and canceled runs.
- 36788c2: Runs record who approved them, when, and through which channel, `ui` or `github-ask`. Adds `ApprovalSource` and `RunApproval` to `@usine/core/run/approval`, moves `OperatorLogin` from `@usine/config/factory` to `@usine/core/operator`, and `RunEngine.approve` and `RunStore.approve` take an `ApprovalSource`; a migration adds `channel` and `approver` to `usine_approvals`.
  
  `Operator.approve` takes the loaded instance and approves as the `operator` login in `usine.yaml`. `RunView.approval` is an `ApprovalView`, and the run page shows “Approved by <login> · <time> · from the UI” or “from the GitHub Ask”.
- f060b57: The run store records when a run closes in `usine_runs.closed_at`, and clears it when a retry reopens the run. `RunSummary` and `RunSnapshot` in `@usine/engine/run-reader` add `closedAt`, and `RunReader.closed` orders runs by it; add the field to code that constructs `RunSummary` or `RunSnapshot`.
- 8f43ed7: A run whose fiber hits a store failure no longer waits for the next restart. The fiber retries a failed store operation four times with exponential backoff from 100 ms, and the engine reconciles every `ReconcileInterval` (three minutes by default, from `@usine/engine/engine`), starting a fiber for every open run that has none, except runs waiting for approval.
- 6764fa7: The run page shows the worker, duration, token usage per pool and session, and why each attempt began. The outline groups consecutive turns of one session, and its error count includes only what the run ended with or the operator must read.
  
  Adds `AttemptStart` to `@usine/core/attempt/start` (`StartedByEvent`, `StartedByRetry`, `StartedByEditAndRetry`, `StartedByInfraRetry`, `StartedAfterRestart`), `Attempt.start`, `Attempt.reattachedAt`, `SessionTokensUpdated.costUsd`, and `brainPool`. `RunEngine.retry` takes a `RetryRequest`, `Operator.retry` takes the loaded instance, `RunDetailView` adds `worker`, `duration`, and `usage` (`RunUsageView`), and a migration adds `usine_attempts.start_json`, `usine_attempts.reattached_at`, and `usine_runs.next_start_json`.
- ec5c4d4: Adds `BoardMoves` to `@usine/engine/board-moves`, which records the operator's board moves in the new `usine_board_moves` table. `Operator.moveBoardItem` records each move before it sends the label swap, and `Operator.githubChanges` lists a matching label change as a `BoardMovedView`, so the run page shows it as the operator's move.
  
  Moves made before this change still show as the agent's label changes.
- b99cdc8: Adds `RunReader.events(runIds)`, which reads the event each run was opened for as `RunEvent` records, in one batch. The event's payload is the item as the trigger saw it.
- 466e711: When an attempt ends without success, the executor commits uncommitted changes, pushes HEAD to `usine/salvage/<run>/<attempt>`, shows the ref in the run drawer, and checks it out for the next retry.
  
  `max_attempt_minutes` and `max_attempt_tokens` have no default: an absent setting leaves that half of the runaway guard off, and an armed limit steers the parent once at 80% before tripping. Consumed tokens count output plus uncached input for Codex, Claude, and Pi. The attempt channel protocol is version 7, and stored protocol-v6 transcripts stay readable.
  
  Startup reconciles retained and crashed attempts before workflow recovery, work is retained if salvage inspection or a snapshot fails, and local credentials and exe.dev grants renew throughout an attempt.
- ba8e26f: `StepExecutor.workers` is an effect that lists the executor's current workers, including a removed worker until its last attempt ends. `RunEngine.discardLeftovers` reads it on each call and discards the leftovers of a removed worker only after its last attempt ends.

### Patch Changes

- 3ed742f: An agent's `[usine:blocked]` report ends the attempt with the new `BlockedFailure` instead of `AgentFailure`, and the loop suppresses the item as after a `QuestionFailure`, so it doesn't open a run on the agent's own blocker comment. Another item change, a non-matching sighting, a retry, or `RunEngine.resolveFailure` lifts the suppression.
  
  Adds `AgentBlockedError` to `@usine/agents/runtime` and `BlockedFailureView` to `@usine/orchestrator/operator`.
- e518906: Upgrades `drizzle-orm` to 1.0.0-rc.5-5935859. Fixes `Schema.TaggedErrorClass is not a function` in `@usine/engine/local-sqlite`, `usine backup`, and `usine export-run` on a plain install.
- 3ed742f: An open pull request that GitHub no longer has leaves the board's open lanes. The poll calls the new `ItemProjectionWriter.markGone`, which sets `goneAt` on the item's projection until a later poll sees the item again, and the board places a gone item by its closed state; a migration adds `gone_at` to `usine_item_projections`.
- 81c048b: The engine reconciles a checkout that a restart kept for reattachment as soon as the run closes the attempt without reattaching it, instead of at the next startup. The salvage is recorded before the next attempt starts from it; if `StepExecutor.interrupt` can't confirm that the parent task stopped, the checkout stays and the run waits for the next reconcile.
- 291d428: Adds `ItemProjectionReader.openIssues(repository)`: the numbers of open issue projections not marked gone.
- 8e2da2d: An agent asks the operator a question by starting its final answer with `[usine:question]`. The attempt ends with the new `QuestionFailure`, which never retries automatically, and **Needs you** shows the question; a child's question is passed to the parent as `AgentQuestionError`.
  
  The loop then suppresses the item: the next item state returns the new `Suppressed` submission result and opens no run. Another item change, a non-matching sighting, a retry, or marking the question answered with `RunEngine.resolveFailure` lifts the suppression.
- 4d4c6bd: Pins `@effect/platform-node-shared` to the version of `effect` these packages pin. Fixes `ERR_MODULE_NOT_FOUND` from the Node entry points and the `usine` command when a plain install resolved a release that needs a newer `effect`.
- 5870baf: Rewrites error messages, API errors, CLI output, and web UI text in the Google developer documentation style. Messages name the problem and the fix, use lowercase common nouns, and quote names from configuration, such as `worker "eu-one"`. The startup line in setup mode is now `usine is running in setup mode at …`.
- 3f13b80: After a restart, a reattached attempt occupies a slot of its worker, so the worker takes no new attempt beyond `max_concurrent_attempts`. At startup, the engine occupies a slot through `StepExecutor.occupy` for each attempt whose checkout it keeps for reattachment, and releases it only after `StepExecutor.interrupt` confirms that the parent task stopped. `RunStore.beginAttempt` logs `Reattached Attempt keeps its own Worker, not the reserved one` at error instead of warning.
- 6d70b40: Fixes startup reconciliation calling `StepExecutor.recover` once per service that the engine layer is provided to. `usine up` reconciles each attempt once instead of four times.
- 2729e91: Startup reconciles the leftover checkout of a succeeded attempt: both executors remove it without salvage or a credential. `RunStore.salvageCandidates` lists every attempt with a `succeeded` flag on `AttemptRecovery`, and the exe.dev executor lists each worker's leftover checkouts once per start.
- 7a5249f: While a worker that a reload removed still runs attempts, its **Worker not configured** entry in **Needs attention** shows how many and offers **Discard leftovers** only after they end. Adds `UnconfiguredWorkerNeed.running` and `RunReader.attemptsByWorker` (`WorkerAttempts.running`).
  
  `RunEngine.discardLeftovers` and `Operator.discardLeftovers` fail with `LeftoversDiscardRejectedError` for a worker that is declared or still runs attempts, and `POST /api/workers/:worker/discard-leftovers` returns 409 with it instead of `{ ok: true }`.
- d799713: An event whose run was canceled, superseded, or revoked, or a queued event that a revoke ignored, opens a new run when the item leaves that state and comes back to it, for example when a label is removed and added again. The new run's event has the dedup key `["reopened", n, <original key>]`, and the engine records each loop's last sighting of an item in the new `usine_loop_items` table.
- c604a43: At startup, the engine records the comments that an open attempt posted on its run's item if its parent task failed before the orchestrator stopped. `@usine/core/attempt/salvage` exports `RecoverySink`, which `Executor.recover` and `StepExecutor.recover` take instead of the salvage callback, with a `comments` recorder.
- f966404: An operator retry of a failed run, plain or edited, fails with `RunRetryBlockedError` (status 409 in the API) while another run of the same loop and item is open.
- e5d9483: Rewords TSDoc for `claimRun` and `RunStore.parkForApproval`.
- 1877119: A runtime store migration drops the index `usine_item_projection_repository`, a duplicate of the unique index `usine_item_projection_number`, and adds a `json_valid` check on `usine_attempts.salvage_json`.
- d933ab6: Each package writes its `tsc -b` build info under `dist/`, so removing `dist` also removes the incremental state. The build info isn't published.
- 32651fd: Startup skips reconciling attempts recorded on a worker that `usine.yaml` no longer declares, logs one warning per start, and lists each such worker in **Needs you** as an `UnconfiguredWorkerNeed` with its attempt count. Declaring the worker again reconciles them at the next start, and **Discard leftovers** (`POST /api/workers/:worker/discard-leftovers`, `RunEngine.discardLeftovers`) stops tracking them without changing the worker.
  
  Adds `StepExecutor.workers`, `RunReader.attemptsByWorker`, and a `leftovers_discarded_at` column in `usine_attempts`.
- Updated dependencies [0fc7e8f]
- Updated dependencies [3ed742f]
- Updated dependencies [0275eff]
- Updated dependencies [af28e0e]
- Updated dependencies [759db71]
- Updated dependencies [31137ed]
- Updated dependencies [af28e0e]
- Updated dependencies [66f6b0b]
- Updated dependencies [a55d12d]
- Updated dependencies [b49ed35]
- Updated dependencies [91e2b70]
- Updated dependencies [990612d]
- Updated dependencies [8e2da2d]
- Updated dependencies [01306e6]
- Updated dependencies [5870baf]
- Updated dependencies [99164fa]
- Updated dependencies [b601259]
- Updated dependencies [2729e91]
- Updated dependencies [42720dd]
- Updated dependencies [c604a43]
- Updated dependencies [42780b5]
- Updated dependencies [e5d9483]
- Updated dependencies [cba7d35]
- Updated dependencies [36788c2]
- Updated dependencies [6764fa7]
- Updated dependencies [466e711]
- Updated dependencies [7b157ff]
- Updated dependencies [7882203]
- Updated dependencies [d933ab6]
- Updated dependencies [a3a230c]
  - @usine/core@0.4.0

## 0.3.0

### Minor Changes

- 8b9d544: Adds operator takeover, session pause and resume, and edit-and-retry (protocol v5). A message to a child holds its result until release, holds pause the elapsed-time limit, and v3 and v4 transcripts stay readable.

### Patch Changes

- 5828a95: Persists Claude and Codex child sessions, and the run drawer shows copyable resume commands. Protocol v6 needs the orchestrator and run host upgraded together; v3 to v5 transcripts stay readable.
- Updated dependencies [5828a95]
- Updated dependencies [8b9d544]
  - @usine/core@0.3.0

## 0.2.0

### Minor Changes

- 3f80f88: Applies `settings.max_children` as a child-session budget per attempt; an excess spawn fails without a retry (protocol v4). v3 transcripts stay readable.
- 388e59d: Adds `usine export-run <runId>`, which saves a run's detail, attempts, and transcripts to a new JSON file (set the path with `--output <path>`). Adds `RunReader.evidence(runId)` and the read-only `runReaderLayer(instanceDirectory)`.
- a36f46e: Adds `max_cycles` (default 3 per loop), a per-item cycle budget with an ask when it's used up and a reset in the UI and API. Agents that share a GitHub App identity review with comments and outcome labels.
- 83edd04: Adds `usine backup <path>`, which copies the runtime database, including committed WAL data, while the orchestrator runs, and never overwrites an existing file.

### Patch Changes

- 162b323: Records executor defects as non-retryable attempt failures with safe operator messages, and matches task relationships by canonical PR paths.
- 5c47dc2: On SIGINT or SIGTERM, the orchestrator drains admitted attempts and defers queued work and retries until restart; a second signal forces a stop.
- b628897: Groups linked issue and PR items into board tasks with their run history and run and attempt counts.
- Updated dependencies [3f80f88]
- Updated dependencies [162b323]
- Updated dependencies [a36f46e]
- Updated dependencies [333eacd]
- Updated dependencies [bd45cf4]
- Updated dependencies [e7adbd8]
- Updated dependencies [57a374f]
  - @usine/core@0.2.0

## 0.1.0

### Minor Changes

- da13037: Runs attempts through an in-process Pi parent with the usine subagents extension and a headless Claude Code child, and streams typed session events over protocol v2.
- 16e7212: Adds per-repository board lane maps, item and label projections from polling, live run data on board cards, quarantined item diagnostics, and lane label moves through the operator API.
- a8d8df4: Adds the Drizzle-backed durable engine with approval, retry, supersede, revoke, and restart recovery; the Node adapter is `@usine/engine/local-sqlite`.
- 24eef02: Adds CLI port overrides, help and version output, and occupied-port diagnostics to `usine up`. The operator API hides infrastructure causes and limits transcript reads, and the drawer loads more than 500 rows.
- fb24c80: Adds Codex app-server and API-key-only Pi children to the subagents extension (protocol v3).
- ae86c6c: Adds `usine up` with a local UI that lists open and recent runs with their transcripts and offers approve, retry, cancel, pause, and unpause. Loop pause state persists in the runtime database.
- 6e61cbf: Adds the local worker runtime: scheduling, isolated Git worktrees, per-attempt credentials, durable transcripts, structured results, and cancellation.
- 1a9669d: Polls GitHub with conditional REST requests, stores trigger cursors in the run database, and turns matching loop state into durable events.

### Patch Changes

- 3041f9d: Moves `Instance.Directory` and `Loop.ApprovalRequirement` to `@usine/core`; `@usine/engine` still exports `InstanceDirectory` and `ApprovalRequirement`.
- Updated dependencies [da13037]
- Updated dependencies [16e7212]
- Updated dependencies [a8d8df4]
- Updated dependencies [27004c2]
- Updated dependencies [57d383b]
- Updated dependencies [fb24c80]
- Updated dependencies [ae86c6c]
- Updated dependencies [6e61cbf]
- Updated dependencies [1a9669d]
- Updated dependencies [bc17c21]
- Updated dependencies [3041f9d]
  - @usine/core@0.1.0

## 0.0.1

### Patch Changes

- 781b664: First publish of the nine usine blocks. `@usine/core` contains the event, run, step, and attempt domain model, the run state machine, and the attempt failure kinds.
