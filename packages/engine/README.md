# @usine/engine

`@usine/engine/factory-events` reads the outbox in sequence order. Closing a run writes its event in the same transaction. The need watcher records openings and closures by need ID and revision. A daily sweep removes events older than 30 days.

The durable run engine for [usine](https://github.com/basaltbytes/usine). It turns a synthetic event into a run with one named step and a durable attempt history. [Run lifecycle](https://github.com/basaltbytes/usine/blob/main/docs/architecture/run-lifecycle.mdx) covers these rules in depth.

The default adapter stores the event ledger and run records in `<instance>/.usine/runtime.sqlite`. A run's id is a hash of its event's dedup key, so submitting the same key again joins the original run, also after a restart.

0.x APIs can change. Supply `effect` at the workspace's pinned version.

## Agent tools

The `ToolCalls` service from `@usine/engine/effects` increments `usine_attempts.tool_calls` atomically. Actions claim a unique key in `usine_effect_applications` before invocation. A repeated key returns the recorded answer or an in-progress error. Startup marks interrupted actions failed. The effect runner never retries them.

## Stores and readers

The engine stores each source's item key unchanged. `ItemProjectionReader.unsettled` finds active items by source, stream, and optional repository. The source owns pending cycle resets. When a step result includes an `Issue`, the same transaction indexes its originating run and item in `usine_run_issues` for `RunReader.issueOrigin`.

Operations without arguments are Effect values: `yield* reader.revision`, `yield* engine.reconcile`, and `yield* budgets.asks`. This also applies to `admitCiFixes`, `awaitingCi`, `drain`, `recoverWorkspaces`, `latestPoolRateLimits`, `pendingResets`, and attention acknowledgement `list`. Each execution reads current state.

- `CursorStore` stores typed keys with JSON values, for efficiency-only trigger cursors such as GitHub watermarks and ETags. Deleting one safely replays events; the ledger deduplicates.
- `LoopControl` stores loop pause state; pausing never edits the loop file. A paused loop opens no run and starts no attempt: the run driver holds a run before it reserves a worker slot, and again if the loop pauses while the run waits for one, until `awaitUnpaused` returns. A run of a paused loop waits in its capacity group until its turn comes, then leaves the group while it is held, so runs of other loops in that group start; after the unpause it waits for its capacity turn again, unless an operator retry ended its wait. An open attempt that a restart interrupted fails before the run holds. An attempt that already runs finishes. A wait reads the pause state again every minute, so an unpause through another `LoopControl` instance or process ends it.
- `LoopSubscriptions` (`/loop-subscriptions`) stores when each loop last became subscribed to its stream, with its trigger key. `subscribe(triggers)` records each loop with its key and returns its `since`: the time the loop was first recorded, its key last changed, or it was last unpaused, whichever is latest. `LoopControl.unpause` moves `since` too. `since(loop)` reads it.
- `ItemProjectionReader` and `ItemProjectionWriter` store the latest issue and pull request snapshots from polling, which the board reads after a restart without querying GitHub. `get` returns one item's projection. `list` returns up to `limit` items of a repository in descending ordinal order. When you specify a source, only its items count toward the limit. `unsettled` returns the keys and stored payloads of items that have neither settled nor disappeared.
- `RepositoryLabelProjectionReader` and `RepositoryLabelProjectionWriter` store each repo's full label catalog from polling, so repos without items still get proposed lanes. Writes change the revision only if the label set changes.
- `EffectApplications` (`/effects`) holds the history of applications by attempt and the GitHub label changes by item. The latest row for a key determines its state.
- `BoardMoves` (`/board-moves`) stores each board move: repo, item, send time, source and destination lanes, labels added and removed, the member, and the GitHub account that sends the labels. The orchestrator records a move before sending its labels, so the factory app's label change for the operator isn't taken for an agent's. `record` returns the move's ID. `answer(id, answer)` stores whether GitHub accepted the labels, once, and adds the `item.moved` entry of an accepted move to the activity log in the same transaction. A move that usine stopped during has no answer and no entry. `onItem(itemKey, since)` returns an item's moves from `since`, oldest first. Moves don't change the revision.
- `PullRequestMerges` (`/pull-request-merges`) stores each pull request that a member merged through usine: repo, item, head, merge commit, method, member, and time, recorded after GitHub merged it. `forItems(itemKeys)` returns the merges of those pull requests, oldest first.
- `ActivityLog` (`/activity`) stores one entry per event of the factory for 90 days (`ACTIVITY_RETENTION`), numbered in the order in which usine stored them. A store that records an event as part of its own change writes the entry in that transaction with `activityWrites`; `append` is for an event that no stored change records. `page` filters by scope, category, project, item, run, and failure in SQL before the limit. A scope of repositories also hides the item of an entry when the item is stored in another repository. `sweep` deletes expired entries, at startup and once a day, in setup mode too. Each entry publishes an `activity-entry` change after its commit.
- `ItemActivity` (`/item-projection`) tells `ItemProjectionWriter` which events happened between an item's stored payload and the new one. It can read the item's board moves and applied effects with `labelWrites`, to name who changed a label. Its default returns none; the orchestrator provides the one that reads GitHub payloads.

`RunReader` reads each summary, including its run state, attempts, and board aggregates, from one read snapshot. Concurrent completion and retries preserve a consistent database snapshot.

- `list()`: lightweight run summaries, newest first, without event payloads or a snapshot read per run. Open runs, recent closed runs, and their attempts use one snapshot, so concurrent completions preserve a consistent list with one entry per run.
- `closed({ limit })`: the runs that closed last, by their last attempt's end.
- `forItems(itemKeys)`: every saved run and its attempts for those items, outside the recent-history window.
- `events(runIds)`: in one batch, the event that opened each run. Its payload is the item as the trigger saw it, before the agent changed it.
- `evidence(runId)`: the run snapshot and all its transcript entries, in append order and unpaged, from one snapshot, consistent while attempts complete or append.
- `attemptsByWorker`: per worker, the attempts that startup still visits, and how many are open.
- `revision`: lets callers reuse an unchanged projection.

`TranscriptBackgroundQuery` reads the latest wait state and work snapshot for each session, even when newer transcript entries fill a page.

For a new transcript entry, `RunStore` publishes `attempt` and `run` changes with `transcript: true`. Worker connectivity reports and session events that affect background waits also publish a narrow `attention` change for the repository. Pool rate-limit reports publish that change for the instance. An applied intervention always publishes a full change, including the item. A token report does the same if it increases stored session usage and at least 30 seconds have passed since the last full change for that attempt. The store tracks this interval in memory. A full change takes precedence over a transcript change for the same audience and target in one transaction.

Transcript usage reads the stored highest token report for each attempt session. Appending a new outbound token report updates that projection in the transcript transaction only if its token total increases. Duplicate envelopes preserve the first stored report. Pool-limit reads use the latest report per billing pool by global append order. Worker and session-state reads search indexed envelope tags. [Transcript read measurements](../../docs/performance/transcript-reads/report.md) cover migration cost, replay parity, and plans with and without SQLite statistics.

The local adapter applies runtime migrations before exposing the store. Run-state and history indexes support the current readers, and attempt ordering uses a run-and-number index. [Runtime store measurements](../../docs/performance/runtime-store/report.md) include the captured SQL, query plans, and migration timing.

## Runtime rules

### Approval and retries

Approval requirements are evaluated before submission. `Submission.approvalDecision`
records the decision with the event, as an `ApprovalDecision` of `@usine/core/run/approval`; snapshots and summaries return it after a
restart. Older events return `None`. Repeated submissions and retries preserve
the original requirement and reason.

- Approval-gated runs wait for an approval event before their first attempt.
- Infrastructure failures retry automatically, up to three attempts, without counting attempts that a provider refused for capacity, or that a restart ended before their agent started (`InfraFailure.cutBeforeAgentStarted`). An infrastructure failure while collecting results after the attempt reports issues waits for an operator retry to avoid opening duplicates. So does a pull request verification that ends with a timeout or a failed `git` or GitHub read, because the agent finished its work. An attempt whose session ended without pushing its branch (`InfraFailure.branchUnpushed`) retries at most once in a run, within the same cap and only if it reported no issues, and its failure message adds the processes that the kernel killed for memory, if the attempt recorded any. Agent, defect, and guard failures also wait for an operator retry. A defect escaping `StepExecutor` is saved as `DefectFailure` with its original cause.
- A provider capacity refusal always retries and never fails the run. `ProviderCapacity` marks the capacity group of the refused Attempt (`CapacityGroup` in `@usine/core/attempt`) as at capacity: its child harness and model, and the holder of the credential that the harness used on the Attempt's Worker. The engine reads the holders through `CredentialHolders`, a port with a default in which each Worker holds its own credentials; the orchestrator's scheduler provides the Gateway of the Workers behind it for the providers it lists, so those Workers share a group. The run driver starts each Attempt through `ProviderCapacity.gate`: a Run that needs a group at capacity releases its Worker slot and waits without an Attempt. After the backoff of `capacityBackoff`, or at the latest reset time that the refusals report, one waiting Run's Attempt tests the group. A refusal of an Attempt that started after the previous one ended lengthens the backoff. A child's `ProviderAnswered` in that Attempt, or the Attempt's end without a capacity refusal, releases the other Runs; an infrastructure failure or a defect lets another waiting Run test the group. The rules are pure transitions in `engine/capacity/state.ts`. Each time a Run waits, including after a restart, it registers its consecutive refusals in the group of the newest one (the `streak` of `capacityRefusals`) from the persisted Attempts, so a refusal in another group neither moves its wait nor lengthens that group's backoff, and it logs the refusals that it leaves out with their groups. A Run that the claim of its slot made wait for another group keeps waiting for that group. `RunEngine.capacityWaits` lists the groups at capacity. `RunEngine.retry` of a Run that waits for a group, with or without a refused Attempt, starts its next Attempt now. Retries resume from the newest pushed salvage, and cancellation stops the wait.
- `RunEngine.retry` of a Run that waits after a capacity refusal starts its next Attempt now, and that Attempt tests the group.
- `RunEngine.retry(runId, request)` takes a `RetryRequest`: the operator login and the task and agent that an edit-and-retry changes.
- `Attempt.start` records why each attempt started: the event, an operator retry or edit-and-retry with its login, an infrastructure or provider capacity retry, or a restart. A reattached attempt keeps its reason and records `reattachedAt`.

### Supersede, revoke, and reopening

A claim checks all open runs on the item. Exclusive loops run alone. Shared loops can overlap until an exclusive event queues ahead of them. A requested CI fix can overlap the wait for its head. Retry uses the saved mode and run again uses the current mode. Both refuse a conflicting open run and name its loop.

- A newer event supersedes a pending, waiting, or queued run of the same loop. A running attempt finishes first; then the item's newest queued event that passes its recheck opens.
- Before it opens, `TriggerCondition` (`/trigger-condition`, supplied by the deployment) re-evaluates the loop's trigger on the item's current state. `Matches` carries the submission that the run opens with; the adapter may replace the loop settings saved with the event, and claiming the event records them. If it no longer matches, the event is recorded as ignored (revoked) and opens no run. If the item's source no longer has the item, the events are revoked and `ItemProjectionWriter.markGone` marks it gone, so the board stops showing it as open.
- Revoke stops pending, waiting, and queued runs; operator cancel also stops a running attempt. Cancel rejects failed and succeeded runs with `RunOperationRejectedError` and preserves their outcomes. Repeating cancel on a canceled run succeeds without changing it.
- If `StepExecutor.interrupt` can't confirm that a canceled attempt's parent task stopped, `RunEngine.cancel` fails with `AttemptCancellationError`, and the attempt keeps its run's worker slot. After `StepExecutor.execute` fails, the engine also calls `interrupt` before it closes the attempt, and keeps the slot the same way if the stop isn't confirmed. The engine records a pending stop before calling the executor. While the stop is pending or unconfirmed, no loop starts a new attempt on the item, on any worker; the run's fiber ends instead of reserving a slot. Each reconcile retries the stop, with its reason (`cancel`, `failed`, or `startup`) passed to `interrupt`, releases the slot once the stop is confirmed, and then starts the fibers of the waiting runs. `UnconfirmedStops` (`/engine`) lists these attempts with their loop and item, and `UnconfirmedStops.empty` lists none, for a process that drives no run.
- The engine records what each loop last saw of an item: a submitted event, or a non-matching sighting. A canceled, superseded, or revoked run keeps its event while the item stays the same, and so does a queued event that a revoke ignored. If the loop saw the item not matching or changed, and it then matches again, the event reopens with the dedup key `["reopened", n, <original key>]`, so the new run gets its own id.
- Succeeded and failed runs always keep their event. A queued event superseded by a newer one stays ignored.

### Run again

`RunEngine.runAgain(runId, request)` opens a new run for the item state of a succeeded or canceled run, with the request's task, agent, step, approval requirement, and cycle limit. Its dedup key, `["operator-run-again", n, <trigger key>]`, is numbered with the trigger event's reopenings, so a later sighting of the unchanged item joins it. The cycle budget can block it (`CycleBlocked`), and the approval gate applies. It fails with `RunOperationRejectedError` for other states and `RunRetryBlockedError` while a conflicting run is open on the item. `RunSnapshot.runAgain` names the original run and who asked.

### Questions, blockers, and resolution

While the loop's newest run on an item failed with a `ConfigurationFailure` that the operator hasn't resolved, an event whose agent definition equals that run's opens no run and returns `Suppressed` with that run, and a queued event stays queued. The hold compares a queued event's agent from the settings that its trigger recheck returns, which carry the loaded agent definition. An event with a changed agent definition opens its run with the event's current settings, and an operator retry or resolution ends the hold. An attempt ending with `QuestionFailure` or `BlockedFailure` starts a suppression of the item for its loop. The loop's next event, usually the agent's own comment, returns `Suppressed` and opens no run; queued events wait. An event with other content, a non-matching sighting, an operator retry, or `RunEngine.resolveFailure` lifts the suppression, and resolving gives the newest queued event its turn.

`RunEngine.resolveFailure(runId, attemptId, operator)` stores the time and operator login of the current failed attempt's resolution in `Attempt.failureResolution`. Pass `Option.none()` if no operator login is configured. Repeats preserve the first resolution time and operator; another attempt or a run no longer failed is rejected. Snapshots and summaries include `resolvedFailureAttemptId`, and resolution updates the revision. The failed outcome and transcript stay in history, and retry remains available.

### Run fibers and restarts

Each open run has one fiber, and the run tables are the only durable state. At startup and every `ReconcileInterval` (three minutes by default), the engine starts a fiber for each open run without one, except runs waiting for approval, and admits compatible queues in order of their oldest event, skipping suppressions and open budget asks. `RunEngine.admitCiFixes` admits only the queues whose newest event is a CI fix; after that fix mismatches, the next event it rechecks can be a trigger match. CI fixes and trigger matches follow the same rule: events are rechecked from newest to oldest. A CI fix that does not match is revoked on its own before the next candidate is rechecked. A trigger mismatch revokes the queued trigger matches together and preserves CI fixes for their own rechecks. The first matching event opens the next run and supersedes older queued events. A missing item revokes the whole queued group. Reconcile skips queues blocked by open runs. After a mismatch, the next candidate is read only while the queue is eligible. A recheck returns the settings the run opens with as `Matches({ settings })`; the engine keeps only the setting keys from it, so the event, item, revision, and CI evidence stay as recorded. A recheck that can't read the item returns `Undetermined` with the settings that it computes without the item: a trigger match opens with them, and a CI fix stays queued for the next reconcile. A failed store operation is retried four times with exponential backoff. If the engine fails while driving a run (a defect, or a write that still fails), the fiber logs the cause and stops until the next reconcile or restart.

After a stop during an attempt, the engine asks `StepExecutor.isLive` whether its parent task survived:

- Live: the engine reattaches the attempt, with its identity, number, and worker, using no retry. `StepExecution.reattach` tells the executor to take over the checkout.
- Finished, and `StepExecutor.outcome` returns the stored result: the engine finishes the attempt with it.
- Otherwise: the attempt fails as an infrastructure failure, and the run continues with attempt N+1. If the transcript has no `Started` message, the agent never ran, so the restart's `InfraFailure` has `cutBeforeAgentStarted`: it always retries, leaves the cap as it was, and attempt N+1 continues the start effects of attempt N, so an effect that applied doesn't apply again. A recorded `SalvageRetained.pushFailure` takes precedence over the restart's failure and doesn't retry.

At startup, before any fiber starts, `StepExecutor.occupy` takes a slot on the worker of each open attempt whose checkout the engine keeps, so no new attempt takes it while the run calls `isLive`. The reattached attempt runs in that slot until it ends. If the run doesn't reattach, the reattachment fails before `ExecutionSink.checkoutAcquired`, or the operator cancels, before or after `checkoutAcquired`, the slot stays taken until `StepExecutor.interrupt` confirms that the parent task stopped. A reattaching run without such a slot passes the worker to `StepExecutor.reserve`, then calls `isLive` again.

A recorded `SalvageRetained.pushFailure` ends the attempt with `GitHubPushFailure`, without an automatic retry. Startup recovery also records this diagnostic on an already failed attempt, unless a restart cut that attempt before its agent started: its failure keeps `cutBeforeAgentStarted`, which the retry cap and `startEffectsOwner` read, and only its salvage has the refusal. A later successful salvage keeps the failure history. Canceled attempts stay canceled. A question or blocker still suppresses the item when a push failure replaces its displayed outcome.

Startup checkout reconciliation runs in the background, at the same time for each worker, and logs its attempt count, progress every 50 attempts, and completion at Info. The attempts on a worker wait only for that worker's startup check, which the host provides as `WorkerStartupChecks` (`/step-executor`); without it, every worker counts as checked. A run starts or continues an attempt once the attempts on its item are reconciled. The attempts of a worker that didn't answer its check in time are kept, each with a slot, and reconciled once the worker answers; until then, no new attempt starts on their items. A cancel waits only until each attempt on its item is reconciled or kept, and reconciles a kept attempt itself, without waiting for the worker's answer. Once a cancel or a retried stop has reconciled a kept attempt, runs on its item no longer wait for it. The first `StepExecutor.sweep` runs after every attempt is reconciled or kept.

A defect during the reconciliation on a worker ends it there, and the engine logs the cause as an error. This also applies to a worker that answers late, after the first sweep. Until the next start, no attempt starts on the items of that worker's remaining attempts, a cancel on them dies with the defect, and no further sweep starts, because it could remove a machine that one of them needs. Other workers continue.

Also at startup, the engine passes every stored attempt on a worker in `StepExecutor.workers` to `StepExecutor.recover`, which records its salvage and reconciles its checkout. An attempt whose recorded salvage is `Rejected` carries it in `AttemptRecovery.rejected`, so the recovery doesn't push the same commit again. It first stops the parent task of each closed attempt. A closed attempt whose parent task is live, or whose liveness can't be read, takes a slot before any run can start an attempt, and holds it until that stop is confirmed. An open attempt whose parent task is live, or whose liveness can't be read, keeps its checkout for the run. When `recover` returns `gone` for a closed attempt, because nothing of it is left on its worker, the engine stops tracking it with `RunStore.discardClosedAttempt`, so later startups skip it. Open attempts and failed recoveries stay tracked. Startup logs one line per worker in `StepExecutor.workers` with the attempts visited, and how many of them had leftovers that recovery found and reconciled, or kept for their run (`kept`), failed to reconcile (`failed`), kept tracked with nothing left on the worker (`empty`), and discarded (`discarded`). Reconciling a finished attempt's checkout removes it when its salvage is pushed or it has nothing to salvage. A checkout whose salvage is retained, partly pushed, or rejected stays on the worker, and each later start reconciles it again and counts it as `kept`. The next start discards an attempt once nothing of it is left. Each reconcile, the startup one included, ends with `StepExecutor.sweep`, which removes the worker resources that no attempt holds, such as a provisioned worker's machines ([#550](https://github.com/basaltbytes/usine/issues/550)) or the Codex homes that a crash left on an SSH worker ([#592](https://github.com/basaltbytes/usine/issues/592)).

The engine handles that checkout's recovery until the reattaching execution runs `ExecutionSink.checkoutAcquired`, which `StepExecutor.execute` runs once preparation has the checkout, never on a failed preparation. If the run closes the attempt first (the task stopped before the run reserved a worker, liveness can't be read, the reattachment failed, or the operator canceled), the engine stops the parent task with `interrupt` and passes the still-open attempt to `recover`, which reconciles regardless of `isLive`. The next attempt resumes from that salvage.

If `interrupt` can't confirm the stop, the checkout and slot stay, the fiber stops before the next attempt and logs `Could not confirm that the parent task of an Attempt its Run does not reattach stopped`, and each reconcile tries again: it reattaches if the task is live, or retries the stop. This applies after another restart too.

Attempts on a worker that `StepExecutor.workers` doesn't list aren't reconciled. `RunEngine.discardLeftovers(worker)` stops tracking them, then passes them to `StepExecutor.discard`, which removes what they left outside their checkouts, such as their Codex homes on an SSH worker, and never fails. Their checkouts stay. For a listed worker (declared, or removed with attempts still running), it fails with `LeftoversDiscardRejectedError`, which names the worker and counts its open attempts.

### Transcripts

Attempt channel envelopes go to an append-only transcript. A redelivered envelope (same attempt, direction, and channel sequence, as a reattached parent can send) keeps the first copy. Envelopes from protocol v3 to v6 still read under v7. Parent and child session events keep their session identity. A new attempt row has no parent model, and a `Started` doesn't change it. An attempt row or `Started` that an earlier version stored with a Pi parent model still reads with it.

`RunReader.latestPoolRateLimits()` reads the newest stored `PoolRateLimitsUpdated` event for each pool by global transcript append order, across all attempts. It queries the existing transcript table through a partial index of rate-limit events, including reports below warning thresholds and reports whose windows have reset. For a pool whose `PoolDescriptor` in `BillingPools` (`@usine/core/agent/pool`) reports its windows `separately`, a report that omits a window keeps that window's stored reading and its reset notification; for every other pool, the latest report replaces both windows. `RunStore` reads `BillingPools` when it starts.

`RunEngine.transcript` takes distinct query types: `TranscriptAllQuery`, `TranscriptTailQuery` and `TranscriptPageQuery` (bounded, with a positive row limit), and `TranscriptUsageQuery`, which returns each session's highest `SessionTokensUpdated` report. Session queries keep each session's launch record with its latest state, so harness session ids and worker paths stay available after completion and outside the loaded page.

Session usage and pool rate-limit projection updates log at Debug, including reports that leave the stored projection unchanged.

The local SQLite runtime seals ended attempts after one hour into Brotli-compressed NDJSON segments of at most 500 rows. A background fiber compresses outside write transactions and seals one attempt per second; it pauses for one minute after a pass. Legacy outcomes without an end time use the attempt's start time. Transcript queries merge segments with late envelopes, preserving append positions, pagination, session metadata, and deduplication. Usage and pool-limit projections remain available after sealing. Read-only run exports decode the same segments without starting maintenance. Sealing warnings include the attempt ID and diagnostic. Malformed stored rows remain hot and are skipped until restart; storage and compression failures retry on a later pass.

Runtime backups use `VACUUM INTO` to omit free pages, including those freed by sealing. The live database reuses those pages for later writes.

Session queries also return each operator input's latest delivery or rejection receipt. Queued, forwarded, delivered, and unread message states remain available outside the loaded page.

The run ledger keeps the submitted agent, rendered task, payload snapshot, and each attempt's child brain across restarts.

### Attempt windows

The sink given to `StepExecutor.execute`, and the `RecoverySink` given to `StepExecutor.recover`, read as `windows` the attempt's own window on the item and the agent's overlapping windows there (`RunStore.attemptWindows`). The harvest reads them after GitHub lists the comments, so attempts started meanwhile count, as does an end recorded when a cancel closed the attempt before the executor stopped. It keeps only comments inside the own window and no other (#429). An attempt that ended before end times were recorded has no window: its harvest keeps no comment, and it overlaps no other attempt.

For issue verification, `RunStore.attemptWindows` also returns each attempt window in the run and the overlapping windows of other runs by the same agent on the same item. A retry can report an issue opened during an earlier attempt. Gaps between attempts stay outside the run's windows.

The sink also reads back the attempt's current-protocol envelopes in append order as `transcript` (`TranscriptAllQuery`), so a reattaching executor resumes its runaway guard.

### Lifecycle decisions

The [lifecycle decisions](src/engine/lifecycle.ts) decide attempt completion, interrupted-attempt recovery, cancellation, operator retry, and whether a new event can replace a run. `RunStore` applies each decision and its step result in one transaction. Completion and restart recovery share the three-attempt cap, and a late executor result can't settle a replacement attempt. Approval, retry, cancel, supersede, and revoke commit through the store, then start or stop the fiber.

## Cycle budgets

A successful outcome with `charge: false` refunds the reservation in the success transaction, including when the operator picks the outcome. A CI fix carries its `ciRefund` through the event queue and records it when it reserves a cycle. When an attempt starts a CI wait on a head whose harvested pull request has a `mergedBase`, the run only merged the base branch, and the same transaction records a `BaseMergeRefund` unless the reservation already has a refund. An operator retry withdraws a `BaseMergeRefund`, and the next attempt’s CI wait decides again. All paths share a limit of three refunds per item, loop, and budget generation. The engine counts reservations with a stored `refund_json` and charges later runs until a reset. Older reservations stay charged. Only charged admissions and completions count toward the limit.

`CycleBudgets` (`/cycle-budget`) stores item-level exhaustion asks and idempotent reset events. `Submission.cycleLimit` defaults to three; schedule adapters pass `None`. Admission reserves the allowance in a transaction, or returns `CycleBlocked` if the item needs a reset. Retries don't count again, and canceled runs without attempts give their reservation back. On upgrade, existing history and queued events get the default budget.

A later refused event updates the ask's latest block for that loop in the admission transaction. This changes its attention revision, so a dismissed entry appears again and identifies the blocked loop. Repeated sightings of each loop's recorded event preserve the revision. The ask ID, exhausted loop, counts, and reset identity stay unchanged.

A reset records a fresh polling request. Trigger adapters read `CycleBudgets.generation(itemKey)` before fetching and put it in `Submission.cycleGeneration` and the event identity. Admission supersedes older observations, including in-flight polls and queued events, and new polling creates an event with current settings. A reset also moves the ask’s blocked CI fix events into the new generation, preserves their recorded prompt, failure diagnostics, and completion actions, and returns the moved event IDs. A repeated reset answer returns an empty list. The deployment's `TriggerCondition` gives a queued CI fix its loop's current approval, agent, models, permissions, CI policy, and cycle limit when its run opens. `RunReader.ciFixRuns` maps a source run to its newest admitted CI fix run and that run's state, including a reopening of the fix event and omitting canceled and revoked fixes. A `Submission` keeps the generated CI handoff instructions that end its task in `ciInstructions`, so a recheck can replace them without matching their wording. Reconciliation checks their current PR head before admission, including after a restart or when the fix loop has no earlier run on the item. Open-PR revocation preserves CI fixes only for the observed head while checks fail, or while checks are absent and mergeability is `CONFLICTING` or `UNKNOWN`; paused loops keep them queued. Labels, restarts, and loop changes never clear an ask.

`CycleBudgets.pendingResets` returns each pending reset with `ciSeen`, whether a CI reconcile has seen it. A reset starts unseen. `markResetsSeen(resets)` marks each one seen, for its item and generation only, after the CI reconcile has admitted the CI fixes that the reset replayed. Polling reads only seen resets, so it acknowledges a reset only after a CI reconcile has had its turn. A reset that was pending before the upgrade starts unseen.

`CycleBudgets.close(askId, "ItemClosed")` closes an ask without a reset, for an item that was closed or merged. It records the ask and the reason in `usine_cycle_ask_closures` and keeps the generation and reservations, so the item's next admission at the limit opens a new ask.

## Drain and shutdown

`RunEngine.handover` prepares a restart that doesn't wait for running agents. `handover(meanwhile)` closes attempt admission for good, runs `meanwhile`, the work that the host ends at the same time, and then waits until no admitted attempt prepares its checkout, reattaches, collects its results, salvages, or applies labels. An agent can finish during `meanwhile`, so its attempt counts too. The handover takes at most `HANDOVER_LIMIT` (5 minutes) in total. The host closes its runtime scope afterward, which stops the running agents, and the next start resumes them. `attemptPhases` returns what each admitted attempt does now, by run; `isShort` tells the phases that a handover waits for.

`RunEngine.drain()` closes attempt admission for good and waits for admitted attempts to store their outcomes. Pending reservations release their slots; approval gates and retries resume after a restart; interrupting the wait leaves admission closed. The host sets a deadline and closes its runtime scope afterward ([Drain](../../docs/architecture/run-lifecycle.mdx#drain)).

`RunEngine.waitForUpgrade(target)` defers new reservations and waits for admitted attempts to persist their outcomes. `upgradeDrain` reports the target version, start time, and deferred run IDs. `cancelUpgrade` resumes these runs without a restart; it does not reopen admission after process shutdown. Cancel the caller's wait before canceling the upgrade. Repeated waits join the pending drain.

`RunEngine.deferForUpgrade(target)` closes the same gate as `waitForUpgrade` without waiting for the admitted attempts.

To handle shutdown during startup, provide `RunEngineShutdown` (`/engine`): a fresh `Deferred<void>` allocated before building the runtime. Completing it closes admission at once, recovered work included. After startup, `drain()` waits for admitted outcomes. The server installs this before building its runtime.

To hold startup recovery, provide `RunEngineHold` (`/engine`): an effect that the engine awaits. The runtime then builds without it, and until the effect completes, the engine drives no run and calls the executor for none: it reattaches, stops, recovers, and sweeps nothing. `intervene` rejects operator input for an attempt that the engine hasn't reached, and `cancel` and `discardLeftovers` wait for the release. The server uses it while an upgrade can still be rolled back.

## Composition

All subpaths are platform-free except the Node adapter `@usine/engine/local-sqlite`, whose `layer` provides SQLite, migrations, and startup recovery. Provide a `StepExecutor`, a `TriggerCondition`, and a `LoopEffects` at the composition root:

```ts
import { Effect, Layer, Option } from "effect"
import { WorkerName } from "@usine/core/worker"
import { InstanceDirectory } from "@usine/core/instance"
import { StepCompletion, StepResult } from "@usine/core/step/result"
import { StepExecutor } from "@usine/engine/step-executor"
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition"
import { LoopEffects } from "@usine/engine/effects"
import { layer } from "@usine/engine/local-sqlite"
import { RunEngine } from "@usine/engine/engine"
import { CursorStore } from "@usine/engine/cursor"
import { LoopControl } from "@usine/engine/loop-control"

const StepExecutorLive = Layer.succeed(StepExecutor)({
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeed(Option.none()),
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  reserve: () => Effect.succeed({
    worker: WorkerName.make("local"),
    kind: "local",
    release: Effect.void,
  }),
  execute: ({ event }) => Effect.succeed(StepCompletion.fromResult(new StepResult({
    message: `Handled ${event.id}`,
    facts: [],
  }))),
  interrupt: () => Effect.void,
})

// Re-checks a queued Event's trigger before its Run opens; this one always matches with the
// saved settings.
const TriggerConditionLive = Layer.succeed(TriggerCondition)({
  recheck: (submission) =>
    Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
})

const EngineLive = layer(InstanceDirectory.make("/path/to/instance")).pipe(
  Layer.provide(StepExecutorLive),
  Layer.provide(TriggerConditionLive),
  // This host's Loops declare no label changes or outcomes.
  Layer.provide(LoopEffects.none),
)

const program = Effect.gen(function* () {
  const engine = yield* RunEngine
  const cursors = yield* CursorStore
  const loops = yield* LoopControl
  // submit, approve, retry, cancel, revoke, inspect, reconcile, read a transcript,
  // list runs, pause/unpause loops, or read and write efficiency-only cursors
})
```

`/engine` exports `RunEngine`, `Submission`, submission results, and typed errors; `/run-reader` exports `RunReader` and its snapshot, summary, run event, and evidence types; `/transcript` exports entries, sequences, and queries. Projection contracts are in `/item-projection` and `/repository-label-projection`, `LoopControl` is in `/loop-control`, and `LoopSubscriptions` is in `/loop-subscriptions`.

`runReaderLayer(instanceDirectory)` (`/local-sqlite`) provides only `RunReader`, on a read-only connection, for maintenance commands. It needs an existing database and never creates tables, migrates, or changes the journal mode. A missing, unreadable, or incompatible database fails with `EnginePersistenceError`.

`backup(instanceDirectory, destination)` (`/local-sqlite`) requires `FileSystem` and `Path`; provide `NodeServices.layer` at the application entry point. It copies every runtime table and committed WAL data while other connections stay open. It opens the source read-only, without migrations. The destination must be a new file in an existing directory that supports hard links; the copy is complete, owner-only, and never overwrites a file. `RuntimeStoreBackupError` gives the failed operation (`open`, `stage`, `copy`, or `publish`), both paths, and the underlying message or code. Logs report failures or the compact copy's byte size. The adapter completes `VACUUM INTO`, syncs the staged file, creates the destination hard link, and syncs the destination directory before reporting success.

`layerWithDatabase` (`/engine`) takes another SQLite-compatible layer providing `RunDatabase` with atomic transactions, `StepOutputStore`, and `TranscriptCodec` (`/database`), plus a `Digest` layer from `effect/crypto`, such as `NodeCrypto.layerDigest`, that hashes dedup keys into run ids. Cloudflare D1 doesn't work with Drizzle RC.4, because its Effect driver can't run the store's transactions.

The Drizzle schema defines usine's tables. After changing it, generate and review a migration:

```sh
pnpm --filter @usine/engine db:generate --name <migration_name>
```

## Shared runtime database

`localSqliteLayer(directory)` provides `RunDatabase`, `TranscriptCodec`, `StepOutputStore`, the matching `SqlClient`, and `ReadSnapshot` from `/database`. The `layer` and `observationLayer` functions in `/local-sqlite` accept that database layer as their second argument. Applications can build the database layer once and pass its context to the engine and the configuration store; each package maintains its own migration ledger in the runtime file.

Standalone `SELECT` statements, including `WITH ... SELECT`, run on a read-only worker connection. WAL lets the main connection append transcripts and commit other writes while that read runs. Statements in transactions and operations on reserved connections use the main connection, including reads of uncommitted data and temporary tables. Every multi-statement `RunReader` read uses `ReadSnapshot.run(database, effect)` to read run state, attempts, transcripts, and board aggregates from one committed snapshot on the worker. The scoped session runs `BEGIN` and `COMMIT`; failures and interruption roll it back before another read uses the connection. The worker tracks the active snapshot ID synchronously. Unrelated reads wait outside the session. Inside a write transaction, snapshot reads reuse that transaction and see its uncommitted state. While the worker is unavailable, snapshots use a transaction on the main connection. Other adapters use a database transaction unless they provide `ReadSnapshot`. Use a transaction or reserved connection for connection-local state, such as temporary tables, `changes()`, and `last_insert_rowid()`. Pragmas and other statement kinds use the main connection.

The worker has a bounded prepared-statement cache. Its errors use the existing `SqlError` channel; a worker exit fails in-flight reads. Closing the database layer terminates the worker. Large result transfer and application-side decoding still consume main-thread time. [Event-loop measurements](../../docs/performance/sqlite-event-loop/report.md) compare this adapter with synchronous and asynchronous drivers.

`localSqliteLayer` also provides `SqliteReader` from `@usine/engine/local-sqlite`. Its `state` effect reports `worker`, `fallback`, or `respawning`. If the read worker stops, pending reads fail with `SqlError`; later reads use the main connection while a supervisor retries startup with bounded backoff. The replacement must pass a probe before serving reads. Closing the database layer stops retries and terminates the worker.

Cached SQLite statements on the main connection use external parent span references containing trace IDs and sampling state. This lets completed request spans and response bodies be collected while statements remain cached. SQL spans retain their request trace relationships and query attributes.

## Attention acknowledgements

`AttentionAcknowledgements` from `@usine/engine/attention` records a dismissal by entry ID and content revision, with the configured operator login and time. Repeating the same dismissal preserves the first record. Undo deletes only that revision. The local runtime store persists these records and invalidates operator projections when they change. Run state, failure resolution, and cycle budgets stay unchanged.

`TranscriptWorkerQuery` returns an attempt's latest `WorkerUnresponsive` or `WorkerResponsive` notice. Later session output does not hide the notice, and recovery replaces the outage in this query.

`prune(current)` deletes acknowledgements whose ID and revision don't match any of the supplied current entries. Pass the complete list, including dismissed entries; an empty list clears all acknowledgements. Pruning preserves matching records and invalidates projections only when it deletes rows.

## Project migration

`migrateProjectLoops` from `/database` accepts repository-to-project assignments and migrates stored loop references before the engine starts. The caller runs it in the configuration transaction. It preserves run and event IDs, deduplication, suppression, pause state, cycle budgets, and attention acknowledgements. Repeating the migration leaves qualified identities unchanged. The implementation uses the supplied `SqlClient` and requires no Node adapter.

## Member authentication

Operator cancellations persist the authenticated member login. The approval migration converts stored `github-ask` channels to `ui` while preserving the approver and removes that channel from the table constraint. The migration folder is `20261029101340_member_approval_source`; the SQLite adapter updates its former ledger name before migrating so an existing instance does not apply it again.

## Test storage

File-backed SQLite fixtures use the shared [SQLite fixture directory helper](../../tooling/test/sqlite.mts), including migration, transcript, and run-reader tests.

See [Development](../../README.md#development) for temporary storage selection and worker concurrency.

## Access control

Operator audit fields accept `OperatorActor`: a GitHub login or the reserved `local admin` actor. Existing stored logins retain their meaning.

## CI waits

`Submission.ciFailureHead` identifies CI fix events for queued-head rechecks. `Submission.ciPolicy` saves the loop's requirement with the event. A successful result with a harvested pushed pull request under the policy ends the attempt in `AwaitingCi` and releases its worker. The wait records the pull request, its head, the policy, and the label changes to apply when CI passes: those that a CI fix inherited in `Submission.ciOnGreen`, then the loop's inline `ci_green` effects from `LoopEffects.declared`, resolved for the Run's item and the pull request. The run driver passes them to `RunStore.finishAttempt` as `CiGreenLabels`. A wait of a Loop that isn't configured anymore records `loopLabels: "unconfigured"` and only the inherited changes. A success whose pull request harvesting couldn't verify fails with `unverifiedHandoffFailure` of the result's `unverifiedHandoff`: an `AgentFailure` for an agent mistake, or an `InfraFailure` that waits for an operator retry when `git` or GitHub couldn't be read, so a finished agent session doesn't run again. The failure message names the reason, and the failed attempt keeps the result, so the operator can read the report and commits. A result without a recorded reason fails with an `AgentFailure`.

A successful report of a pull request loop with a CI policy whose harvested head is the head in the trigger payload (`headRefOid`) starts no CI wait. Its report must name a declared Loop outcome with the outcome marker, even for a Loop with one outcome, and the Run succeeds with it. Without one, the Attempt fails with an `AgentFailure` that says it pushed no commit. On a report that pushed a new head, the outcome marker is ignored and logged. `StepExecution.requiresCi` tells the executor that the run has a CI policy. These open runs reserve no slot and start no fiber after restart. `RunEngine.awaitingCi` reads the durable waits; `settleCi(runId, expectedHead, resolution)` atomically updates their run and attempt outcomes, preserves the session end time, and ignores stale observations. Operator cancel also cancels the waiting attempt.

An admitted CI fix closes its source run as `HandedOff` with the fix run ID and failure reason. The source attempt also ends neutrally. A same-loop fix for the recorded failed head can pass cycle-budget admission while the source awaits CI, since its attempt has ended. Refused fixes and exhausted budgets leave the source failed.

`CiTimedOut` settles a pending CI deadline, and `CiIncomplete` a partially run workflow, as an `InfraFailure`, preserving the session end time and pushed result. The failed run requires operator attention; settlement does not restart the agent. Its `Failed` state keeps the recorded wait in `unfinishedCi`, so `operatorActions` reports `canApplyCiLabels` and the operator can apply its label changes after CI on the same head passes.

`RunEngine.watchCiRerun` registers an accepted rerun for unresolved incomplete waits with the same repository, workflow run ID, and head. `awaitingCi` reads ordinary waits and active `RerunWatch` records without changing them. Before each read, the CI monitor calls `expireCiRerunWatches` to remove expired watches and logs each expiry. A watch lasts for another CI timeout period and survives a restart. Resolving or reopening the failure removes the watch. The attempt and its original failure stay in history.

Polling run summaries omit task prompts, step results, attempt prompts, harvested comments, and agent personas from SQL selections. They extract only the pull request URL from a step result. Run and task detail use full snapshots. Board reads select current runs with SQL windows and aggregate historical counts, timing, loop states, and PR links; token attribution reads only run and attempt identities and terminal status. Recent closed-run lists apply their limits in SQL.

## Persistence contracts

The domain services are the persistence boundary. `RunDatabase` is the current SQLite composition service; another SQL dialect supplies the same domain ports through Effect layers. Self-hosted instances use SQLite and hosted instances use Postgres, with schemas and migrations owned by each adapter.

`src/database/dialect.ts` centralizes SQLite query expressions, including JSON access and aggregation. Keep JSON paths literal where they match expression indexes. The [persistence inventory](../../docs/persistence.md) lists every store and its dialect dependencies.

`test/contracts/persistence.test.ts` registers adapters against the port suites. An adapter fixture supplies service layers, isolated storage, reopening, and write-failure injection. These contracts run through `pnpm test`, alongside SQLite-specific migration and query-plan tests.

## Durable worker tests

Build each durable worker with `durableWorker(name, make)` in [workers.ts](src/effects/workers.ts). Add its name to `DurableWorkerName` and supply a [fault proof](test/contracts/durable-workers.ts) for that name. The engine type check reports missing proofs.

The SQLite contract crashes at every write between the external action and its saved result. It checks recovery, ordering on the same item, isolation of handler and decoding failures, and recovery after a five-second write outage. Tool calls use the handler's answer while the result write is pending. Replaying the same call key returns that answer without invoking the handler again.

## Schema contracts

Engine records and errors use nominal Schema brands. Construct records with their schema’s `make` method. Persistence encoding and decoding run inside Effects. Invalid stored data fails with `EnginePersistenceError`; internal encoding failures are defects.

Run `pnpm --filter @usine/engine check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

## Step outputs

`StepOutputStore` (`/step-outputs`) writes full documents idempotently by attempt and name. `/step-outputs/sqlite` provides the SQL adapter on the application's `SqlClient`, with gzip bodies and a separate migration ledger. `/step-outputs/memory` provides the same contract with an injected attempt-success reader. `list` reads metadata by opaque item key and optional output type; `read` returns a document by attempt and name, and `readCompressed` returns its metadata with the stored gzip body, for a reader that sends the body as it is, and `decompress` decodes that body to the JSON text. They expose only succeeded attempts. Lists use binary order by attempt ID, then output name.

`prune(closedBefore)` deletes the body of every output, whatever its attempt's outcome, whose item closed or merged before `closedBefore`, and records `prunedAt` on its metadata; it returns how many bodies it deleted. The SQL adapter reads `settledAt` from the source projection by item key. An output of an open item, of an item that polling never stored, or of a schedule run keeps its body. `list` still returns a pruned output, with `prunedAt`, and `read` and `readCompressed` fail with `StepOutputPrunedError`. A rewritten body clears `prunedAt`. The memory adapter reads close times from an injected reader, which defaults to no closed items.

The local database composition provides `StepOutputStore` alongside `RunDatabase`. `layerWithDatabase` requires both ports. The engine writes documents before `finishAttempt`; replay preserves one row per output. Run reads and exports include only `StepResult.outputs` refs.

## Loop effects

`LoopEffects` (`/effects`) supplies declarations, bindings, and handlers. `EffectRunner` records each inline application before calling its handler. It skips applied keys and reverses changes in reverse order when a run discards its result.

Each attempt records its moments in the same transaction as the state change. An attempt that replaces one that a restart cut before its agent started records no `start` moment: `startEffectsOwner` returns the first attempt cut that way, whose ID the keys and templates of the start effects use, while each application records the attempt that delivered it. A worker expands committed moments into pending applications and resumes them at startup. An interrupted non-idempotent delivery becomes a failure for the operator to check. When a restart records the same result again, an outcome's interrupted effect fails the attempt with the outcomes to pick, and the effect of a question or blocker stays failed; neither is delivered again by itself. Retrying creates a new application with the same key, arguments, and context.

`LoopEffects.outcomes(loop)` returns the named outcomes of the loop's current definition. For such a loop, before the engine records a successful completion, including a stored completion recovered after a restart, it reads the outcome from the report's `[usine:outcome <name>]` marker; a loop with one outcome needs no marker. It applies the outcome's label change, unless the run wouldn't record the success, and records the outcome in `StepResult.outcome`. A report without a marker, or with an undeclared name, fails the attempt and the run with `AgentFailure`, applies no label, and starts no other attempt; so does a label change that GitHub refuses. The attempt keeps the report as its result, and `RunState.Failed.pickableOutcomes` lists the loop's outcomes. `RunEngine.pickOutcome(runId, attemptId, outcome, operator)` applies the picked outcome's label change from the loop's current definition, records it on the attempt's result, resolves the failure, and moves the run to `Succeeded`; it fails with `RunOperationRejectedError` when the run doesn't offer the outcome anymore and with `OutcomeLabelsRefusedError` when GitHub refuses the change. `Submission.outcomeInstructions` saves the outcome list that ends the task, before any CI instructions, so the recorded prompt can exclude it.

## Memory-kill records

`RunStore.recordOutOfMemory` persists each container's available kernel task names and host PIDs with its kill count. Re-recording a container replaces its record; reattachment adds another container. Attempt snapshots aggregate both the counts and process lists. Older stored records decode with empty process lists.
