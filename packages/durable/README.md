# @usine/durable

Runs each attempt's coordinator in the orchestrator. The coordinator is the [event-driven coordinator](#event-driven-coordinator): it handles each lifecycle event of an attempt with a rule, or with a structured completion from the agent's decision brain, and starts the agent's Claude Code, Codex, OpenCode, or Pi child in the attempt's checkout. It has no parent session and no model credential of its own. It keeps each attempt in the attempt journal, so after an orchestrator restart, an unfinished attempt continues from its last committed transition. [Attempt execution](https://github.com/basaltbytes/usine/blob/main/docs/architecture/execution.mdx) covers the attempt runtime and live channel.

Brain specifications use the branded `Harness` ID from `@usine/core/agent/brain`. Configuration checks registered harnesses through the platform-free `@usine/agents/harness` catalog before an attempt starts. Each child launch repeats harness admission.

## Agent tools

The journal stores tool selections and the budget in `RunSpec`. The server binds handlers separately on every attachment and passes the set from `AttemptRequest` to each delegated `ChildRequest`. The journal contains no handlers or plugin credentials.

## Issue verification

`harvestedResult` rejects a report with any unverified issue as an `AgentFailure`. The `OutsideWindows` message covers issues created outside the run's attempts or during an overlapping attempt by the same agent on the same item in another run. A GitHub read failure also requires operator action. Automatically repeating the attempt could open duplicate issues.

## Entry points

- `/attempt-runtime`: the `AttemptRuntime` contract that the executor calls, with `AttemptRequest`, `StoredRequest`, and `AttemptReport`.
- `/live`: the Node composition. `layer` provides the event-driven coordinator as `AttemptRuntime`, with structured completion, the attempt journal on the runtime database's `SqlClient`, and the child backends from `@usine/agents`. It takes no argument and opens no file of its own.
- `/coordinator/journal`: the `AttemptJournal` port of the event-driven coordinator, with its records and errors. `/coordinator/memory` and `/coordinator/sqlite` provide its adapters; see [Coordinator journal](#coordinator-journal).
- `/testing`: the event-driven coordinator with stub children for whole-attempt tests, and a stub `AttemptRuntime` for executor tests.

```ts
import { layer as durableLayer } from "@usine/durable/live";

// Provides AttemptRuntime and AttemptJournal; requires the Harnesses registry
// shared with the executor and the runtime database's SqlClient.
const attempts = durableLayer.pipe(Layer.provide(Layer.mergeAll(harnesses, database)));
```

`/live` doesn't install an HTTP dispatcher: the orchestrator installs it at startup with `@usine/agents/http-dispatcher`.

## Run an attempt

`execute(request, io)` opens the attempt's journal, or finds it by attempt ID after a restart, and waits for the outcome. `isLive(attemptId)` is true from the first `execute` until the sink receives the terminal envelope or the attempt is settled, so a restarted orchestrator reattaches the attempt. For an attempt that the journal doesn't have, `isLive` is false, `finished`, `request`, and `unsupervised` return `None`, and `cancel` and `settle` change nothing.

After confirming cancellation and stopping the relay, the caller can call `settle(attemptId)` to persist that the attempt is no longer live. Settlement keeps the attempt's outcome and outbox. Repeated calls are safe.

After the terminal envelope, `finished(attemptId)` returns `ReportRecorded` with the report, `FailureRecorded` with the failure, or what the executor stored with `recordResult(attemptId, result)` after it harvested the checkout: `ResultRecorded` for a harvested result, or `FailureRecorded` for the failure that the attempt ends with instead of its report. If the orchestrator stopped before the engine recorded the outcome, it finishes the attempt with this instead of running the agent again.

`attached(attemptId)` completes once an `execute` in this process relays the channel; the runaway guard waits on it to deliver a reattached attempt's due warning (#178).

`recordUnsupervised(attemptId, unsupervised)` stores the unsupervised time that the runaway guard counted, and `unsupervised(attemptId)` reads it back for a reattached attempt's guard (#178). It never decreases and is none until a guard records it.

`io` receives `Started` with no parent model, then the Worker notices sent before the start, the children's `SessionEvent`s in order, `InterventionApplied` or `InterventionRejected`, and one `Final`, `Failed`, or `Interrupted`. The [outbox](#event-driven-coordinator) reserves each envelope in the journal before the sink receives it, so a reattached `execute` delivers pending envelopes before new output, with their payloads, sequences, and timestamps; the transcript keeps one copy. A pending terminal envelope keeps the attempt live until delivery completes.

`AttemptRequest.host` (`@usine/agents/child-host`) is where the worker runs children: `LocalProcess` here or `RemoteShell` over SSH. The coordinator passes it and the worker's name to every child, and tags child logs with the attempt ID. `AttemptRequest.environment` is the whole environment of every local child and its commands; on `RemoteShell`, it's exported over the machine's own.

The journal doesn't store the host or environment. It stores the run spec, worker, and worktree as a `StoredRequest`, which `request(attemptId)` returns, so a reattachment knows its run spec, base commit, and worktree. After a restart, or after the executor releases the attempt, the coordinator waits for the next `execute` to supply the host and environment before it launches or resumes a child.

`AttemptRequest.gatewayCredential`, supplied the same way, is the credential kind that the worker's gateway uses for the children, from the worker's latest preflight, or none if they use their harness's login. The coordinator records it on each child's `ChildSession` at start, so usage counts the child in the right pool. A preflight during the attempt applies to its next child, including a resumed child after a restart.

Every child receives the stored rendered loop task unchanged. The child's `SessionStarted.prompt` records its exact initial prompt for the run page, including its persona, task, context, and completion instructions. Older transcripts leave this field absent.

The coordinator runs children through `Delegations` in `src/coordinator/delegation/`, which it creates once for each attempt with the attempt journal, the child backend, the attempt's outbox, and the attachment of the `execute` call. It owns the attempt's live child, the operator input that a child queued and hasn't reported read, each child's Hold and pause, and the order of operator input, its receipts, and the coordinator's transitions. It has three operations:

- `run` runs a delegation to the event that ends it: a report, a reserved report, a capacity refusal, an interruption, or a failure. It launches the child or resumes its saved conversation, restores its supervision and unread input, forwards its events to the outbox, and saves its progress in the journal. The journal records when a child's launch returns: after a restart, a delegation whose launch never returned resumes its saved conversation if available, or launches fresh in its slot if no conversation was saved or the harness reports it unavailable. Launching fresh emits no `SessionFinished` or `ChildInterrupted` for the unfinished launch. An unreadable saved conversation or a changed worker, machine, checkout, harness, or harness home ends the child as interrupted and uses a budget slot. `run` records the event on the delegation, then sends every receipt that the ended child owes, before it returns.
- `intervene` applies operator input to a child; see [Coordinator operator input](#coordinator-operator-input).
- `commit` runs a transition of the coordinator in order with operator input, so no receipt falls between a transition's envelopes.

The delegation commits the child's continuation identity (session ID, harness, home, and Codex model provider ID), worker, cumulative usage, and partial output before relaying them. Saved child identity excludes credential routes and billing metadata. Each launch resolves the current credential kind and repeats admission, including after a restart. Recovery keeps the child ID, child-session budget slot, and persisted operator hold and pause. Launch admission requires `resume-session` for the worker's placement and credential route.

A child's `SessionOperationError` and a child that ends without a report are infrastructure failures, so the engine can retry the attempt from its recorded salvage. A child's `HarnessRefusedError`, for a request that the harness refused, ends the attempt with `AgentFailure` and the harness's message, without a retry or a replacement child, also when the child resumed after a restart. A child's provider capacity refusal ends the attempt with `ProviderCapacityFailure`, which keeps the usage-limit reset time, so the engine's retry waits for it.

`AttemptReport.answeredOperator` is the child's `SessionResult.answeredOperator`: the child read an operator message or steer after its last tool call. `harvestedResult(report, facts, outputs)` builds a `StepCompletion`, and fails such a report with `AgentFailure` if the checkout has no facts or outputs.

## Coordinator rules

`src/coordinator/rules.ts` holds the policy of the event-driven coordinator from [#1150](https://github.com/basaltbytes/usine/issues/1150) as three pure functions. It imports only `@usine/core` schemas and performs no IO.

- `ruleFor(event, context)` returns the rule's `Decision` for a `CoordinatorEvent`.
- `clamp(decision, context)` checks a decision from a rule or a model against the event and resolves its defaults.
- `apply(state, decision)` returns the next `CoordinatorState` and the effect intents: `Delegate` starts a child, `Finish` ends the Attempt, and `Ignored` gives the reason a decision changed nothing.

`ModelDecision` is the contract that a model handler answers with. `Schema.toJsonSchemaDocument(ModelDecision)` has one branch per tag, and its free-text fields are optional wherever the event supplies the text. A `RetryChild` without an assignment tells the replacement to continue from the checkout, with the previous child's report when it answers a report. A `Complete` without a message completes with the report. A rule's `Decision` adds two tags that a model can't choose: `StartChild` and `Misconfigured`.

The rules handle each lifecycle event as follows:

- `AttemptStarted` delegates child 1 with a fixed context.
- `ChildReported` with a reserved marker fails the Attempt with `BlockedFailure`, `QuestionFailure`, or `AgentFailure`. Without a marker, it completes the Attempt with the report.
- `ChildInterrupted` delegates one replacement in the next child-session budget slot, with a context that tells the child to inspect the checkout and continue. With no slot left, the Attempt fails with `InfraFailure`.
- `ChildAtCapacity` fails the Attempt with `ProviderCapacityFailure`, which keeps the time the provider's usage limit resets. `ChildFailed` fails it with `InfraFailure`.
- `ChildMisconfigured`, which a child's `UnknownModelError` becomes, fails the Attempt with `ConfigurationFailure`: the Attempt's agent, the harness, the model, and the harness's message. The engine doesn't retry it.

A model may answer only a report without a reserved marker or an outcome marker. For every other event, `clamp` applies the rule, so a reserved marker always wins, a report with an outcome marker completes the Attempt with the report unchanged, and an interrupted child, which left no report, can't complete the Attempt. `clamp` also applies the event's rule when it gets `StartChild` for a child event, and it turns a `RetryChild` past the budget into `Failed`. `apply` ignores a decision about a child other than the latest one, a decision about a child before the first child starts, a repeated start, and anything after the Attempt settles, so an interruption gets at most one replacement. For each of these, it returns one `Ignored` intent whose `reason` is `StaleChild`, `NotStarted`, `AlreadyStarted`, or `AttemptSettled`, so the coordinator can log why nothing happened.

## Event-driven coordinator

The coordinator in `src/coordinator/runtime.ts` provides `AttemptRuntime`. It needs `AttemptJournal`, `ChildBackend`, and `WakeUp`, and no model credential. It handles each lifecycle event in four steps:

1. `buildAttemptContext` reads the journal: the event, the first 4,000 characters of the rendered task, the CI policy, each delegation with the latest two reports up to 4,000 characters and earlier ones as one line, and the last 2,000 characters of the latest child's output. It shortens the task, output, and reports so the encoded context stays within 16,000 characters, and keeps the event whole.
2. `WakeUp.handle(event, context, attempt)` returns a `RecordedDecision`, or `None` to apply the event's rule. `attempt` carries the attempt ID, the event's journal sequence, the stored `RunSpec` with the agent's brain, and an effect that returns the attached `AttemptRequest`, so a model handler can open a session on the attempt's worker, and `recordUsage`, which relays a model call's cumulative usage as a `SessionTokensUpdated` session event. A `RecordedDecision` names its handler, `rule`, `completion`, or `session`, and a model's decision also records its `HandlerSession`: the brain, credential route, billing pool, and usage of the model call. `WakeUp.rules` sends every event to its rule. `completionWakeUp` (`src/coordinator/completion.ts`), which `/live` uses, decides a report without a reserved marker or an outcome marker with a structured completion; see [Structured completion](#structured-completion).
3. `AttemptJournal.decide` records the decision; the first one recorded for the event wins.
4. `clamp` and `apply` from the rules check it and return the next state and intents, which one `transition` commits with the event and the envelopes they reserve.

The first event starts child 1 with the rendered task, and the transition reserves `Started` without a parent model. A delegation runs after its transition commits, through `Delegations` over the journal. The event that ends it is recorded with `settleDelegation` before the next transition, so a restart reads it instead of starting another child. A restart also applies a decision recorded before its transition instead of calling the handler again, and resumes a child that saved its session with the same child ID and budget slot. A child that stopped before it saved its session is replaced once within the child-session budget; a child whose launch never returned resumes its saved conversation if available, or launches fresh in its slot if no conversation was saved or the harness reports it unavailable. An unreadable saved conversation or a changed worker, machine, checkout, harness, or harness home ends the child as interrupted and uses a budget slot. A stored state, decision, or delegation outcome that no longer decodes, as after an upgrade changed its shape, ends the attempt with `InfraFailure` and logs the attempt ID and the record. A process stop interrupts the `execute` call, which detaches before its child stops. The delegation then aborts, and the child's harness leaves the session to resume: a Claude Code child's turn is interrupted, and a Codex child is detached without a turn interrupt. The stop waits up to 10 seconds for the child. A delegation whose child hasn't started is interrupted. When a cancel or a failed sink ends the call, nothing resumes the child, so its delegation is interrupted while the call is attached and the child's host stops it.

The outbox relay in `src/coordinator/outbox.ts` reserves each envelope in the journal before the sink receives it and acknowledges it after, so the next `execute` sends unacknowledged envelopes again. Worker notices before `Started` wait for it and are forgotten only once the transition that reserves `Started` commits; notices after the terminal envelope are dropped.

`src/coordinator/attachment.ts` tracks the `execute` call that relays an attempt in one `SubscriptionRef` with explicit states: `Detached`, `Attaching` while the call's outbox attaches, `Attached` while its children run, and `Releasing` after a process stop, until the call detaches. A cancel or a failed sink records why the call ends. A second `execute` call waits for the first to detach. The runtime drops an attempt's in-process state once the attempt has an outcome that its sink received, or is settled, and no call relays it or waits to. It doesn't need a `settle` for that, so a completed or failed attempt leaves no state behind. A late Worker notice or `attached` call doesn't bring the state back.

`intervene` routes operator input to a child, as described in [Coordinator operator input](#coordinator-operator-input). `cancel` stops the running child or interrupts the running handler, relays `Interrupted`, and ends `execute` with `AgentFailure`. It settles a journal with no outcome, because the coordinator has no canceled status. A journal with an outcome is left for the caller, so a worker drain leaves an undelivered terminal envelope live.

### Structured completion

`completionWakeUp` needs `Harnesses`. For a `ChildReported` without a reserved marker or an outcome marker, when the agent has a `decision` brain, it calls `complete` on the agent's harness with the `decision-completion` role: a structured value, no conversation, and no usine tools. A harness that can't turn its own tools off runs them read-only, so the role doesn't require `closed-tools`. The brain is the agent's harness with the `decision` model and effort. The session is a `RoleSession` whose ID is `parent:<attempt>:decision:<sequence>` and whose parent is the reporting child, on the attached request's host, worker, checkout, and environment, with the credential route that `workerAdmissionContext` reads for the child. The prompt holds the encoded `AttemptContext`, and the answer is a `ModelDecision` whose optional text is `null`, empty, or whitespace-only when absent, with a one-sentence reason. The answer's JSON Schema has no string length keyword, which strict provider modes may not accept, so the handler checks that required text isn't empty or whitespace-only.

Every other event, and an agent without a `decision` brain, takes its rule without a model call. A brain that admission refuses, a `CompletionError` of any reason, an answer that leaves required text empty or whitespace-only, and a decision that `clampRejection` rejects (a replacement past the child-session budget) return `None`, so the rule applies, and log the reason at Warning. The completion's usage is relayed with `recordUsage`, including the usage that a failed completion reports.

### Coordinator operator input

`ReturnAnswer` targets the session that reported a waiting answer. The coordinator forwards the action without changing the session’s hold or pause.

`Interventions` in `src/coordinator/interventions.ts` handles the transcript side of one attempt's operator input: `intervene` records the input's sequence in the journal, appends the input to the transcript through the outbox, and records its first receipt. `Delegations.intervene` applies the input and orders these writes with the child's receipts and the coordinator's transitions:

- Input for a child goes to that child. Input addressed to the parent (`ParentTarget`, which means the attempt's coordinator) goes to the live child, and its receipts set `InterventionState.forwardedTo` to the child. This covers steers, operator messages, interrupts, and releases, and the runaway guard's warning, which is a parent steer.
- Input addressed to the parent waits while the open delegation's child starts, as after a reattachment, so the runaway guard's restored warning reaches the resumed child.
- With no live or starting child, or for a child that ended, the receipt is `InterventionRejected`. Input before `Started` or after the terminal envelope fails with `AgentFailure`, because the channel admits no receipt there.
- Before the child applies the input, the journal stores the Hold and pause that the input implies with `supervise`, and a message with `queueInput`. The coordinator then corrects them to what the child reports, or restores them if the child refuses the input, so an input that the child applied survives a stop. A held child keeps its result until `Release`, so the attempt's outcome waits for it. A resumed child after a restart gets its stored Hold and pause, and its idle report with whether that report answered the operator.
- A working child queues a message: the journal keeps it until the child reports it. A message that the child read at once is forgotten. A read gets a second `InterventionApplied`. An unread input stays stored, so a child resumed after a restart reads it, and is rejected once the child's delegation ends, or before the `Interrupted` of a cancel that stops the child. `forgetInput` removes the input and reserves its second receipt in one journal write, so a stop can't repeat the receipt or keep a settled input. Every receipt for a child's input precedes the envelopes of the event that its end produces.

## Testing

```ts
import { layer, StubChildren } from "@usine/durable/testing";

const attempts = layer();
// In the test: the next child's report completes the attempt.
const child = yield* (yield* StubChildren).next;
yield* child.reply("Fixed it.");
```

- `layer()` provides the event-driven coordinator as `AttemptRuntime`, with `ChildBackend` and `StubChildren`. The coordinator decides by its rules alone, so a child's report completes the attempt. Its attempt journal is in memory. `layer({ journal })` takes another journal: to simulate a restart, build a second layer on the same journal, such as an already built memory journal or the SQLite journal on the same file.
- `StubChildren.next` waits for the next child. A `StubChild` exposes `request`, `emit(event)`, `reply(message)`, `readQueued`, `block(message)`, `ask(question)`, `fail(message)`, `limit(message, resetsAt)`, `crash(message)`, `interrupted`, and its `interventions`. `limit` ends a child with a usage limit and its reset time. `crash` ends the child without a result, as a Claude child whose output stream fails. A held child replies after `Release`. A reply answers the operator if the child read an operator message after its last emitted `ToolStarted`.
- `stubChildBackendLayer` provides the stub children alone, to compose the coordinator with another journal.
- `stubAttemptRuntime(storage, parent)` is an in-memory `AttemptRuntime` for executor and engine tests that run no children. `parent` scripts each attempt's final message or `AttemptReport` (`completes`, `worksFor(millis)`, or a `StubParent`). Rebuilding it on the same `StubStorage` simulates a restart. `StubStorage.unsupervised` contains what `recordUnsupervised` stored, and `attached` completes when `execute` starts recording.

Recorded Claude Code and Codex restart scenarios run in `pnpm --filter @usine/durable test` and CI. They replace only the child transport, keep the real adapters, and run each attempt on the event-driven coordinator, rebuilding `AttemptRuntime` on the same SQLite attempt journal during an active command. The credential-change case simulates a gateway change from subscription to API-key credentials on resume. It checks the derived billing pool on resumed child usage events and the pool and login on Codex rate-limit events. Vendor traffic remains the recorded subscription session. See the [agents recording commands](../agents/README.md#transport-replay-tests) to refresh the fixtures.

## Test storage

SQLite journal fixtures use the shared [SQLite fixture directory helper](../../tooling/test/sqlite.mts).

See [Development](../../CONTRIBUTING.md#development) for temporary storage selection and worker concurrency.

## Coordinator journal

`AttemptJournal` stores what the event-driven coordinator from [#1150](https://github.com/basaltbytes/usine/issues/1150) needs to resume an attempt: the stored request, an append-only ledger of events with their decisions, the coordinator state, the delegations it decided with what each child saved and the event that ended it, an outbox of channel envelopes that the sink hasn't acknowledged, the harvested result, the runaway guard's unsupervised time, and the operator's supervision and queued input for each child.

- `open` creates the journal, or returns the existing one unchanged.
- `decide` records the first decision for an event and returns it to every later caller, so a restarted coordinator applies the recorded decision instead of deciding again.
- `transition` appends the event with that decision, replaces the state, records `Delegate` and `Finish` intents, and reserves envelopes in one transaction. It fails with `StaleRevision` if the expected revision isn't current.
- `reserve` and `acknowledge` keep the outbox in sequence order across restarts.
- `startDelegation` marks a decided delegation started, or returns the progress saved since an earlier run started it. `saveProgress` applies one typed `ProgressChange`, and `settleDelegation` keeps the first event that ended the delegation. `reserveWithProgress` applies a change and reserves envelopes in one transaction: the coordinator relays a child's `ToolStarted` or `ToolFinished` with the change to its in-flight calls, so each tool event is one journal write. A tool event that the outbox refuses, while no `execute` call is attached or after the terminal envelope, changes no in-flight call: the saved calls are the ones that the transcript shows open, which a resumed child reports interrupted.
- `recordResult` stores the harvested result, or the failure that harvesting gave, and `recordUnsupervised` keeps the longest unsupervised time.
- `supervise` replaces a child's Hold and pause; a child with neither has no stored supervision. `queueInput` and `forgetInput` keep the operator inputs that children queued, and `forgetInput` reserves the input's receipts in the same transaction. `recordInbound` advances the sequence of the next operator input.
- `settle` keeps the outcome and the outbox, and advances the revision, so a late transition fails as stale.

The coordinator encodes events, decisions, and state as JSON; the journal stores them without reading them. Breaking a ledger invariant is a defect: an operation on an attempt that was never opened, a transition after `Finish`, a decision other than the recorded one, or an envelope out of sequence.

`memoryAttemptJournalLayer` from `/coordinator/memory` keeps the journal in a `Ref`. `sqliteAttemptJournalLayer` from `/coordinator/sqlite` requires `SqlClient`; the application supplies the runtime database's connection. Its dialect SQL, Drizzle schema, and embedded migrations are in `src/coordinator/sqlite/`, with their own `usine_attempt_journal_migrations` ledger. Run `pnpm db:generate` after changing the schema. `test/contracts/` runs one contract suite against both adapters, plus a SQLite write-failure check.

The [stop-path contract](test/contracts/stop-paths.ts) counts the journal writes during cancellation and repeats the attempt with a SQLite crash at each write. It checks that cancellation commits before the child stops, recovery leaves the attempt settled, and replay preserves a single terminal record.

## Storage contracts

The coordinator keeps each attempt in the attempt journal, in the runtime database. It doesn't open `.usine/durable.sqlite`, where earlier versions kept the Pi parent's tasks; that file can be deleted. See the [persistence inventory](../../docs/persistence.md) for the storage boundaries and adapter test matrix.

## Schema contracts

Attempt runtime records and errors use nominal Schema brands. Encoding failures in runtime operations are defects; a `JournalError` fails the operation with `InfraFailure`.

Run `pnpm --filter @usine/durable check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

## Step outputs

For a success, `AttemptRuntime.recordResult` stores a `StepCompletion` containing the step result and full output documents. `finished` returns that completion after a restart, so the engine can persist bodies before recording success even after checkout cleanup.

Child recovery checkpoints the native session reference before the first prompt and continuation timestamps before each recovery turn. In-flight tool calls and unread operator-message IDs restore from the attempt journal. The agents package supplies the same continuation policy for a coordinator restart and live transport recovery: supervised children wait for guidance, working children receive one continuation followed by unread input, and a fourth continuation within ten minutes fails.
