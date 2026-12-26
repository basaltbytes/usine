import { itemReferenceFor } from "../item/reference.ts";
import { jsonKey } from "@usine/core/json-key";
import { type AccessDenied, requirePermission } from "@usine/core/access";
import { sameAgent } from "@usine/core/agent";
import { type AttemptId } from "@usine/core/attempt";
import type { LoadedInstance } from "@usine/config/instance";
import { type RunId } from "@usine/core/run";
import type { StepOutput, StepOutputName, StepOutputRef } from "@usine/core/step/output";
import {
  type CompressedStepOutput,
  type StepOutputPrunedError,
  StepOutputStore,
} from "@usine/engine/step-outputs";
import * as RunState from "@usine/core/run/state";
import {
  RunEngine,
  type RunStoreError,
  type UnconfirmedStop,
  UnconfirmedStops,
} from "@usine/engine/engine";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { GitHubIdentity, type GitHubWriter } from "@usine/github/identity";
import { OperatorLogin } from "@usine/core/operator";
import { LoopControl } from "@usine/engine/loop-control";
import { RunReader, type RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import {
  type TranscriptEntry,
  TranscriptPageQuery,
  TranscriptSequence,
  TranscriptSessionsQuery,
} from "@usine/engine/transcript";
import {
  Array as EffectArray,
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Schema,
} from "effect";
import { settledItemState } from "../../board/items.ts";
import { WorkerStatus } from "../../worker-status.ts";
import { repositoryScope } from "../access.ts";
import { machineView } from "../machines/projection.ts";
import { fillText } from "../page.ts";
import {
  declaredWorkers,
  readEngineWaits,
  readTranscript,
  readUnrecordedEnds,
  runDuration,
  runSummaryView,
  workerWaits,
  runView,
  transcriptEvent,
} from "../projection.ts";
import { PersonalTokenView, RunDetailView, UnconfirmedStopView } from "@usine/api/run";
import {
  ColdTranscriptRequest,
  TranscriptPayload,
  type TranscriptRequest,
} from "@usine/api/transcript";
import { TranscriptAttemptNotFoundError } from "../errors.ts";
import { RunUsageReader } from "../usage/usage.ts";
import { runUsageSource } from "../usage/projection.ts";
import {
  AttemptReportView,
  RunBriefView,
  type RunTextPart,
  RunTextPageView,
  RunTranscriptCursor,
  RunTranscriptPageView,
  type TranscriptTextView,
} from "@usine/api/run";
import { runTextPage, textExcerpt, transcriptEntries, transcriptPageBytes } from "./projection.ts";
import { StepOutputNotFoundError } from "../errors.ts";

/** Whether `writer` acts as a user's login rather than a bot's. */
const isPersonalLogin = (writer: GitHubWriter) => Schema.is(OperatorLogin)(writer.account.login);

/** The transcript rows that one read of a transcript page loads. */
const TRANSCRIPT_PAGE_ROWS = 20;

const makeRunPages = Effect.gen(function* () {
  const reader = yield* RunReader;
  const controls = yield* LoopControl;
  const itemReader = yield* ItemProjectionReader;
  const describeItem = yield* itemReferenceFor;
  const usageReader = yield* RunUsageReader;
  const stops = yield* UnconfirmedStops;
  const engine = yield* Effect.serviceOption(RunEngine);
  const readWaits = readEngineWaits(engine);
  const workerStatus = yield* WorkerStatus;
  const outputStore = yield* StepOutputStore;
  // Absent before GitHub is connected in setup.
  const identity = yield* Effect.serviceOption(GitHubIdentity);

  /**
   * Returns the operator's token that a personal identity gives the Run's Attempts, or null for
   * the App and before GitHub is connected. A personal identity's writer is known without a
   * request.
   */
  const personalTokenOf = Effect.fn("Operator.personalToken")(function* (snapshot: RunSnapshot) {
    if (Option.isNone(identity) || identity.value.kind !== "personal") return null;
    const writer = yield* identity.value.writer.pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not read the personal identity's account; the Run view names no token",
          {
            runId: snapshot.run.id,
            errorTag: error._tag,
            message: error.message,
          },
        ),
      ),
      Effect.option,
    );
    return Option.match(Option.filter(writer, isPersonalLogin), {
      onNone: () => null,
      onSome: ({ account }) =>
        PersonalTokenView.make({
          login: OperatorLogin.make(account.login),
          permissions: snapshot.permissions,
        }),
    });
  });

  /**
   * Returns the unconfirmed stop on the Item of the open Run of `snapshot`, which keeps
   * the Run from starting an Attempt, or null.
   */
  const blockingStop = Effect.fn("Operator.blockingStop")(function* (
    snapshot: RunSnapshot,
    unconfirmedStops: ReadonlyArray<UnconfirmedStop>,
  ) {
    if (!RunState.isOpen(snapshot.run.state)) return null;
    const stop = unconfirmedStops.find(({ itemKey }) => itemKey === snapshot.itemKey);
    if (stop === undefined) return null;
    const fields = {
      runId: snapshot.run.id,
      unstoppedRunId: stop.runId,
      attemptId: stop.attemptId,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const attempts =
      stop.runId === snapshot.run.id
        ? snapshot.attempts
        : (yield* reader.inspect(stop.runId)).attempts;
    const attempt = attempts.find(({ id }) => id === stop.attemptId);
    if (attempt === undefined) {
      yield* Effect.logWarning(
        "The Run with the unconfirmed stop has no such Attempt; the Run view shows no wait",
        fields,
      );
      return null;
    }
    return UnconfirmedStopView.make({
      runId: stop.runId,
      attemptNumber: attempt.number,
      worker: stop.worker,
    });
  });

  /** Reads a Run's snapshot and what its detail and brief show besides the transcript. */
  const runContext = Effect.fn("Operator.runContext")(function* (
    instance: LoadedInstance,
    runId: RunId,
  ) {
    yield* Effect.annotateCurrentSpan({ runId });
    const [snapshot, states, unconfirmedStops, inFlight, provisioning, reconnecting] =
      yield* Effect.all(
        [
          reader.inspect(runId),
          controls.states,
          stops.list,
          workerStatus.machines,
          workerStatus.provisioning,
          workerStatus.reconnecting,
        ] as const,
        { concurrency: "unbounded" },
      );
    yield* requirePermission("read", repositoryScope(instance, snapshot.repository));
    const openAttempt = snapshot.attempts.find((attempt) => Option.isNone(attempt.outcome));
    // The machines are oldest first, so the last is the newest Attempt's.
    const machine = [...inFlight]
      .reverse()
      .find(
        (candidate) =>
          candidate.state !== "deleting" &&
          (Option.contains(candidate.runId, runId) ||
            (openAttempt !== undefined && Option.contains(candidate.attemptId, openAttempt.id))),
      );
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const [usage, unrecordedEnds, settled, unconfirmedStop, engineWaits] = yield* Effect.all(
      [
        usageReader.read(runUsageSource(snapshot)),
        readUnrecordedEnds(reader, snapshot),
        settledItemState(snapshot.itemKey).pipe(
          Effect.provideService(ItemProjectionReader, itemReader),
        ),
        blockingStop(snapshot, unconfirmedStops),
        readWaits,
      ],
      { concurrency: "unbounded" },
    );
    const currentAgent = instance.agents.find(({ name }) => name === snapshot.agent.name);
    return {
      snapshot,
      paused,
      runWorkers: declaredWorkers(instance.config.workers),
      waits: workerWaits(provisioning, reconnecting),
      engineWaits,
      agentDefinitionChanged:
        currentAgent !== undefined && !sameAgent(snapshot.agent, currentAgent.agent),
      worker: snapshot.attempts.at(-1)?.worker ?? null,
      settledItemState: Option.getOrNull(settled),
      duration: runDuration(snapshot.attempts, unrecordedEnds),
      usage,
      unconfirmedStop,
      machine: machine === undefined ? null : machineView(machine),
    };
  });

  const detail = Effect.fn("Operator.detail")(function* (
    instance: LoadedInstance,
    runId: RunId,
    request: TranscriptRequest = ColdTranscriptRequest.make(),
  ) {
    const { snapshot, paused, runWorkers, waits, engineWaits, ...context } = yield* runContext(
      instance,
      runId,
    );
    const item = yield* describeItem(
      itemReader,
      snapshot.itemKey,
      instance.loops.find(({ name }) => name === snapshot.run.loop)?.trigger.on,
    );
    const [transcript, sessionState, personalToken] = yield* Effect.all(
      [
        readTranscript(reader, snapshot, request),
        Effect.forEach(
          snapshot.attempts.filter((attempt) => Option.isNone(attempt.outcome)),
          (attempt) => reader.transcript(TranscriptSessionsQuery.make({ attemptId: attempt.id })),
          { concurrency: "unbounded" },
        ),
        personalTokenOf(snapshot),
      ],
      { concurrency: "unbounded" },
    );
    return RunDetailView.make({
      ...context,
      personalToken,
      run: runView(snapshot, paused, runWorkers, waits, engineWaits, item),
      eventDedupKey: snapshot.event.dedupKey,
      eventPayload: snapshot.event.payload,
      transcript: transcript.events,
      sessionState: sessionState.flat().map(transcriptEvent),
      earlierTranscript: transcript.earlier,
    });
  });

  const brief = Effect.fn("Operator.brief")(function* (instance: LoadedInstance, runId: RunId) {
    const { snapshot, paused, runWorkers, waits, engineWaits, usage, ...context } =
      yield* runContext(instance, runId);
    const report = EffectArray.findLast(snapshot.attempts, (attempt) =>
      Option.exists(attempt.result, ({ message }) => message !== ""),
    );
    const view = RunBriefView.make({
      ...context,
      run: runSummaryView(summarizeRun(snapshot), paused, runWorkers, waits, engineWaits),
      task: textExcerpt(snapshot.task),
      resultMessage: Option.match(snapshot.step.result, {
        onNone: () => null,
        onSome: ({ message }) => textExcerpt(message),
      }),
      report: Option.match(
        Option.flatMap(report, (attempt) =>
          Option.map(attempt.result, ({ message }) => ({ attempt, message })),
        ),
        {
          onNone: () => null,
          onSome: ({ attempt, message }) =>
            AttemptReportView.make({
              attemptId: attempt.id,
              number: attempt.number,
              report: textExcerpt(message),
            }),
        },
      ),
      eventDedupKey: snapshot.event.dedupKey,
      usage: { tokens: usage.tokens, pools: usage.pools },
    });
    yield* Effect.logDebug("Read a Run brief", {
      runId,
      attempts: snapshot.attempts.length,
      taskLength: snapshot.task.length,
    });
    return view;
  });

  const runText = Effect.fn("Operator.runText")(function* (
    instance: LoadedInstance,
    runId: RunId,
    part: RunTextPart,
    attempt: Option.Option<AttemptId>,
    offset: number,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, part, offset });
    const snapshot = yield* reader.inspect(runId);
    yield* requirePermission("read", repositoryScope(instance, snapshot.repository));
    if (part !== "report") {
      const text = Match.value(part).pipe(
        Match.when("task", () => snapshot.task),
        Match.when("result", () =>
          Option.match(snapshot.step.result, {
            onNone: () => "",
            onSome: ({ message }) => message,
          }),
        ),
        Match.when("event", () => jsonKey(snapshot.event.payload)),
        Match.exhaustive,
      );
      return runTextPage(runId, part, null, text, offset);
    }
    const reported = Option.match(attempt, {
      onNone: () =>
        EffectArray.findLast(snapshot.attempts, (candidate) => Option.isSome(candidate.result)),
      onSome: (id) => EffectArray.findFirst(snapshot.attempts, (candidate) => candidate.id === id),
    });
    if (Option.isSome(attempt) && Option.isNone(reported))
      return yield* TranscriptAttemptNotFoundError.make({ runId, attemptId: attempt.value });
    return Option.match(reported, {
      onNone: () => runTextPage(runId, part, null, "", offset),
      onSome: (found) =>
        runTextPage(
          runId,
          part,
          found.id,
          Option.match(found.result, { onNone: () => "", onSome: ({ message }) => message }),
          offset,
        ),
    });
  });

  const encodePayload = Schema.encodeEffect(Schema.toCodecJson(TranscriptPayload));
  /** Returns a transcript entry's kind, session, and JSON text without either. */
  const transcriptText = Effect.fn("Operator.transcriptText")(function* (entry: TranscriptEntry) {
    const event = transcriptEvent(entry);
    const encoded = yield* encodePayload(event.payload).pipe(Effect.orDie);
    const fields = Schema.is(Schema.JsonObject)(encoded) ? encoded : {};
    const sessionEvent = event.payload._tag === "SessionEvent" ? event.payload.event : undefined;
    const body =
      sessionEvent !== undefined && Schema.is(Schema.JsonObject)(fields.event)
        ? fields.event
        : fields;
    const { _tag: _kind, session: _session, ...rest } = body;
    return {
      sequence: event.sequence,
      receivedAt: event.receivedAt,
      direction: event.direction,
      kind: sessionEvent?._tag ?? event.payload._tag,
      session: sessionEvent?.session.id ?? null,
      text: jsonKey(rest),
    };
  });

  const transcriptPage = Effect.fn("Operator.transcriptPage")(function* (
    instance: LoadedInstance,
    runId: RunId,
    attempt: Option.Option<AttemptId>,
    before: Option.Option<TranscriptSequence>,
    offset: number,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, offset });
    const snapshot = yield* reader.inspect(runId);
    yield* requirePermission("read", repositoryScope(instance, snapshot.repository));
    const selected = Option.match(attempt, {
      onNone: () => Option.fromUndefinedOr(snapshot.attempts.at(-1)),
      onSome: (id) => EffectArray.findFirst(snapshot.attempts, (candidate) => candidate.id === id),
    });
    if (Option.isNone(selected)) {
      if (Option.isSome(attempt))
        return yield* TranscriptAttemptNotFoundError.make({ runId, attemptId: attempt.value });
      return RunTranscriptPageView.make({
        runId,
        attemptId: null,
        attemptNumber: null,
        entries: [],
        next: null,
      });
    }
    const { id: attemptId, number } = selected.value;
    const views: Array<TranscriptTextView> = [];
    let used = transcriptPageBytes(runId, attemptId, number);
    let cursor = before;
    let start = offset;
    let next: RunTranscriptCursor | null = null;
    let reads = 0;
    while (true) {
      reads += 1;
      const rows = yield* reader.transcript(
        TranscriptPageQuery.make({ attemptId, before: cursor, limit: TRANSCRIPT_PAGE_ROWS }),
      );
      const newestFirst = [...rows].reverse();
      const texts = yield* Effect.forEach(newestFirst, transcriptText);
      const filled = fillText(transcriptEntries(texts), start, used, views.length > 0);
      views.push(...filled.views);
      used = filled.used;
      const stopped = filled.next === null ? undefined : texts[filled.next.index];
      if (filled.next !== null && stopped !== undefined) {
        next = RunTranscriptCursor.make({
          attempt: attemptId,
          before: TranscriptSequence.make(stopped.sequence + 1),
          offset: filled.next.offset,
        });
        break;
      }
      const oldest = rows[0];
      if (rows.length < TRANSCRIPT_PAGE_ROWS || oldest === undefined) break;
      cursor = Option.some(oldest.sequence);
      start = 0;
    }
    yield* Effect.logDebug("Read a transcript page", {
      runId,
      attemptId,
      entries: views.length,
      reads,
      next: next === null ? null : { before: next.before, offset: next.offset },
    });
    return RunTranscriptPageView.make({
      runId,
      attemptId,
      attemptNumber: number,
      entries: views,
      next,
    });
  });

  const outputNotFound = (runId: RunId, name: StepOutputName, reason: string) =>
    Effect.logInfo("Step output read found no output", { runId, name, reason }).pipe(
      Effect.andThen(Effect.fail(StepOutputNotFoundError.make({ runId, output: name }))),
    );

  /**
   * Finds the newest succeeded Attempt of the Run that stored output `name`, and that output's
   * ref. Fails with `StepOutputNotFoundError` too when the caller can't read the Run.
   */
  const findOutput = Effect.fnUntraced(function* (
    instance: LoadedInstance,
    runId: RunId,
    name: StepOutputName,
  ) {
    const notFound = (reason: string) => outputNotFound(runId, name, reason);
    const snapshot = yield* reader
      .inspect(runId)
      .pipe(Effect.catchTag("RunNotFoundError", () => notFound("no such run")));
    yield* requirePermission("read", repositoryScope(instance, snapshot.repository)).pipe(
      Effect.catchTag("AccessDenied", () => notFound("the caller can't read the run's project")),
    );
    for (const attempt of EffectArray.reverse(snapshot.attempts)) {
      if (!Option.exists(attempt.outcome, ({ _tag }) => _tag === "Succeeded")) continue;
      const ref = Option.flatMap(attempt.result, ({ outputs }) =>
        EffectArray.findFirst(outputs, (candidate) => candidate.name === name),
      );
      if (Option.isSome(ref)) return { attemptId: attempt.id, ref: ref.value };
    }
    return yield* notFound("no succeeded attempt stored it");
  });

  const output = Effect.fn("Operator.runOutput")(function* (
    instance: LoadedInstance,
    runId: RunId,
    name: StepOutputName,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, name });
    const { attemptId } = yield* findOutput(instance, runId, name);
    const stored = yield* outputStore.readCompressed(attemptId, name).pipe(
      Effect.tapErrorTag("StepOutputPrunedError", (pruned) =>
        Effect.logInfo("Step output read found its body pruned", {
          runId,
          attemptId,
          name,
          prunedAt: DateTime.formatIso(pruned.prunedAt),
        }),
      ),
    );
    if (Option.isNone(stored))
      return yield* outputNotFound(runId, name, "the store has no body for it");
    yield* Effect.logDebug("Read a step output", {
      runId,
      attemptId,
      name,
      size: stored.value.output.size,
      compressed: stored.value.gzip.length,
    });
    return stored.value;
  });

  const outputRef = Effect.fn("Operator.runOutputRef")(function* (
    instance: LoadedInstance,
    runId: RunId,
    name: StepOutputName,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, name });
    const { ref } = yield* findOutput(instance, runId, name);
    return ref;
  });

  const outputContent = Effect.fn("Operator.runOutputContent")(function* (
    instance: LoadedInstance,
    runId: RunId,
    name: StepOutputName,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, name });
    const { attemptId } = yield* findOutput(instance, runId, name);
    const stored = yield* outputStore.read(attemptId, name);
    if (Option.isNone(stored))
      return yield* outputNotFound(runId, name, "the store has no body for it");
    return stored.value;
  });

  return { detail, brief, runText, transcriptPage, output, outputRef, outputContent } as const;
});

/** A failure to read a Run page: a refused read, a store failure, or a missing Attempt. */
type RunPagesError = AccessDenied | RunStoreError | TranscriptAttemptNotFoundError;

/** Reads one Run's detail, brief, text pages, and transcript pages. */
export class RunPages extends Context.Service<
  RunPages,
  {
    /**
     * Reads one Run and a bounded transcript page, where `request` selects the latest, newer, or
     * earlier activity.
     */
    readonly detail: (
      instance: LoadedInstance,
      runId: RunId,
      request?: TranscriptRequest,
    ) => Effect.Effect<RunDetailView, RunPagesError>;
    /**
     * Reads the Run without its event payload and transcript, with the beginnings of its task
     * prompt, result message, and newest kept report.
     */
    readonly brief: (
      instance: LoadedInstance,
      runId: RunId,
    ) => Effect.Effect<RunBriefView, RunPagesError>;
    /**
     * Reads the page of one of the Run's texts from `offset`. For `report`, reads the report of
     * `attempt`, or of the newest Attempt that kept one.
     */
    readonly runText: (
      instance: LoadedInstance,
      runId: RunId,
      part: RunTextPart,
      attempt: Option.Option<AttemptId>,
      offset: number,
    ) => Effect.Effect<RunTextPageView, RunPagesError>;
    /**
     * Reads a page of `attempt`'s transcript, or the newest Attempt's, newest entry first: from the
     * newest entry before `before`, starting `offset` into that entry's text.
     */
    readonly transcriptPage: (
      instance: LoadedInstance,
      runId: RunId,
      attempt: Option.Option<AttemptId>,
      before: Option.Option<TranscriptSequence>,
      offset: number,
    ) => Effect.Effect<RunTranscriptPageView, RunPagesError>;
    /**
     * Reads output `name` of the newest succeeded Attempt of the Run that stored one, with its gzip
     * body. Fails with `StepOutputNotFoundError` too when the caller can't read the Run, and with
     * `StepOutputPrunedError` when retention deleted the body.
     */
    readonly output: (
      instance: LoadedInstance,
      runId: RunId,
      name: StepOutputName,
    ) => Effect.Effect<
      CompressedStepOutput,
      StepOutputNotFoundError | StepOutputPrunedError | RunStoreError
    >;
    /**
     * Reads the ref of output `name` of the newest succeeded Attempt of the Run that stored one,
     * without its body. Fails with `StepOutputNotFoundError` too when the caller can't read the Run.
     */
    readonly outputRef: (
      instance: LoadedInstance,
      runId: RunId,
      name: StepOutputName,
    ) => Effect.Effect<StepOutputRef, StepOutputNotFoundError | RunStoreError>;
    /**
     * Reads output `name` of the newest succeeded Attempt of the Run that stored one, with its
     * decoded content. Fails with `StepOutputNotFoundError` too when the caller can't read the Run.
     */
    readonly outputContent: (
      instance: LoadedInstance,
      runId: RunId,
      name: StepOutputName,
    ) => Effect.Effect<StepOutput, StepOutputNotFoundError | StepOutputPrunedError | RunStoreError>;
  }
>()("@usine/orchestrator/operator/run-pages/run-pages/RunPages") {
  static readonly layer = Layer.effect(RunPages, makeRunPages);
}
