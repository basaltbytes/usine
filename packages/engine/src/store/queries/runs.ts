import { type ActivityActor, type ActivityEvent, usineActor } from "@usine/core/activity";
import { FactoryDepth, RunClosed } from "@usine/core/factory-event";
import { jsonKey } from "@usine/core/json-key";
import { effectMoments } from "../../database/schema.ts";
import type { EffectMoment } from "@usine/core/effect";
import type { OutcomeName } from "@usine/core/loop";
import type { RecordChange } from "../changes.ts";
import { changeRecorder } from "../changes.ts";
import type { AttemptContext, AttemptId, FailureResolution } from "@usine/core/attempt";
import type { OperatorRetryStart, StartedAfterRestart } from "@usine/core/attempt/start";
import type { Event, EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { ItemMode, LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import type { ApprovalSource } from "@usine/core/run/approval";
import type { StepName } from "@usine/core/step";
import * as RunState from "@usine/core/run/state";
import type { StepResult } from "@usine/core/step/result";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { DateTime, Effect, Option, Schema } from "effect";
import { jsonExtract } from "../../database/dialect.ts";
import type { RunDatabaseClient } from "../../database/database.ts";
import {
  approvals,
  ciRerunWatches,
  attempts,
  events,
  factoryEvents,
  ignoredEvents,
  runAgainEvents,
  runs,
  runIssues,
  steps,
  triggerEvents,
} from "../../database/schema.ts";
import { RunNotFoundError } from "../../engine/error.ts";
import { RunSnapshot } from "../../run-reader/model.ts";
import type { Submission } from "../../engine/submission.ts";
import {
  approvalFromRow,
  attemptFromRow,
  decodeNextStarts,
  decodeRunIds,
  decodeRunRows,
  encodeAgent,
  encodeAttemptStart,
  encodeDateTime,
  encodeFailureResolution,
  encodePayload,
  encodeRunState,
  encodeStepResult,
  eventFromRow,
  runAgainFromRow,
  runFromRow,
  stepFromRow,
} from "../codec.ts";
import { memberActor } from "../../activity/model.ts";
import { activityWrites } from "../../activity/queries.ts";
import { attemptQueries } from "./attempts.ts";
import { eventQueries } from "./events.ts";

const decodeNewestRun = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ runId: RunId, tag: Schema.Literals(RunState.STATE_TAGS) })),
);
const decodeOpenRuns = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      itemKey: ItemKey,
      runId: RunId,
      loop: LoopName,
      itemMode: Schema.OptionFromNullOr(ItemMode),
      state: RunState.RunState,
    }),
  ),
);

export const approvalEvents = alias(events, "approval_event");

export const runSelection = {
  itemKey: triggerEvents.itemKey,
  runId: runs.runId,
  eventId: runs.eventId,
  loop: runs.loopName,
  state: runs.stateJson,
  resolvedFailureAttemptId: runs.resolvedFailureAttemptId,
  openedAt: runs.openedAt,
  closedAt: runs.closedAt,
  repository: runs.repository,
  revision: runs.revision,
  task: runs.task,
  agent: runs.agentJson,
  stepName: steps.stepName,
  result: steps.result,
  approvalDecision: triggerEvents.approvalDecisionJson,
  lane: triggerEvents.lane,
  approvedAt: approvalEvents.receivedAt,
  approvalChannel: approvals.channel,
  approver: approvals.approver,
  againFrom: runAgainEvents.fromRunId,
  againRequestedBy: runAgainEvents.requestedBy,
} as const;

const recordClosure = Effect.fn("FactoryEvents.recordClosure")(function* (
  database: RunDatabaseClient,
  payload: typeof RunClosed.Type,
  depth: FactoryDepth,
) {
  const payloadJson = yield* Schema.encodeEffect(RunClosed)(payload);
  const { id, closedAt } = payloadJson.run;
  yield* Effect.annotateCurrentSpan({ id, depth });
  yield* database
    .insert(factoryEvents)
    .values({
      kind: "run.closed",
      subjectKey: jsonKey([id, closedAt]),
      payloadJson,
      depth,
      recordedAt: closedAt,
    })
    .onConflictDoNothing()
    .execute();
});

type ClosedState = Exclude<RunState.RunState, RunState.Open>;

const failureTag = (attempt: RunSnapshot["attempts"][number] | undefined) =>
  Option.flatMap(attempt?.outcome ?? Option.none(), (outcome) =>
    outcome._tag === "Failed" ? Option.some(outcome.failure._tag) : Option.none(),
  );

/** Returns who closed the Run: the member who canceled it or picked its outcome, usine, or its Agent. */
const closingActor = (state: ClosedState, closed: RunSnapshot): Option.Option<ActivityActor> => {
  if (state._tag === "Canceled")
    return state.reason._tag === "OperatorCanceled"
      ? memberActor(state.reason.by)
      : Option.some(usineActor);
  const last = closed.attempts.at(-1);
  // Only an outcome pick makes a Run succeed on an Attempt whose failure is resolved.
  if (
    state._tag === "Succeeded" &&
    last !== undefined &&
    Option.contains(closed.resolvedFailureAttemptId, last.id)
  )
    return memberActor(Option.flatMap(last.failureResolution, (resolution) => resolution.operator));
  return Option.some({ kind: "agent", name: last?.agent ?? closed.agent.name });
};

const closingEvent = (state: ClosedState, closed: RunSnapshot): ActivityEvent => ({
  type: "run.closed",
  details: {
    state: state._tag,
    outcome: Option.getOrNull(Option.flatMap(closed.step.result, ({ outcome }) => outcome)),
    failure: state._tag === "Failed" ? Option.getOrNull(failureTag(closed.attempts.at(-1))) : null,
    fixRun: state._tag === "HandedOff" ? state.fixRunId : null,
  },
});

/**
 * Why a failed Attempt becomes resolved. An outcome pick closes the Run in the same transaction,
 * and the activity log records that closing instead of the resolution.
 */
type ResolutionCause = "resolved" | "outcome-picked";

const storedStateTag = jsonExtract(runs.stateJson, "$._tag");
export const openState = inArray(storedStateTag, [...RunState.OPEN_STATE_TAGS]);
export const unstartedState = inArray(storedStateTag, [...RunState.UNSTARTED_STATE_TAGS]);

/** Returns the Run row queries that run on the caller's transaction. */
export const runQueries = (database: RunDatabaseClient, record?: RecordChange) => {
  const { changedRun, changedAttempt } = changeRecorder(database, record);
  const activity = activityWrites(database, record);
  const { attemptRows } = attemptQueries(database, record);
  const { snapshotRouteByRun } = eventQueries(database);

  const selectRuns = () =>
    database
      .select(runSelection)
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .innerJoin(steps, eq(steps.runId, runs.runId))
      .leftJoin(approvals, eq(approvals.runId, runs.runId))
      .leftJoin(approvalEvents, eq(approvalEvents.eventId, approvals.eventId))
      .leftJoin(runAgainEvents, eq(runAgainEvents.eventId, runs.eventId));

  const runRows = Effect.fn("RunStoreQueries.runRows")(function* (runId: RunId) {
    const rows = yield* selectRuns().where(eq(runs.runId, runId)).execute();
    return yield* decodeRunRows(rows);
  });

  const snapshotWithSubject = Effect.fn("RunStoreQueries.snapshotWithSubject")(function* (
    runId: RunId,
  ) {
    const [storedRuns, storedAttempts, routes] = yield* Effect.all([
      runRows(runId),
      attemptRows(runId),
      snapshotRouteByRun(runId),
    ]);
    const storedRun = storedRuns[0];
    const route = routes[0];
    if (storedRun === undefined || route === undefined) {
      return yield* RunNotFoundError.make({ runId });
    }
    const snapshot = RunSnapshot.make({
      event: eventFromRow(route),
      factoryDepth: route.factoryDepth,
      itemKey: route.itemKey,
      run: runFromRow(storedRun),
      step: stepFromRow(storedRun),
      attempts: storedAttempts.map(attemptFromRow),
      resolvedFailureAttemptId: Option.fromNullishOr(storedRun.resolvedFailureAttemptId),
      closedAt: Option.fromNullishOr(storedRun.closedAt),
      approval: approvalFromRow(storedRun),
      approvalDecision: Option.fromNullishOr(storedRun.approvalDecision),
      lane: Option.fromNullishOr(storedRun.lane),
      runAgain: runAgainFromRow(storedRun),
      repository: storedRun.repository,
      revision: storedRun.revision,
      task: storedRun.task,
      agent: storedRun.agent,
      openedWith: route.agent,
      itemMode: route.itemMode,
      permissions: route.permissions,
      ciPolicy: Option.fromNullishOr(route.ciPolicy),
      check: Option.fromNullishOr(route.check),
    });
    return { snapshot, subject: route.subject };
  });

  const snapshot = (runId: RunId) =>
    snapshotWithSubject(runId).pipe(Effect.map(({ snapshot }) => snapshot));

  const recordMoment = Effect.fn("RunStore.recordMoment")(function* (
    runId: RunId,
    moment: EffectMoment,
    outcome: Option.Option<OutcomeName> = Option.none(),
  ) {
    const [last] = yield* database
      .select({ attemptId: attempts.attemptId })
      .from(attempts)
      .where(eq(attempts.runId, runId))
      .orderBy(desc(attempts.attemptNumber))
      .limit(1)
      .execute();
    if (last === undefined) return;
    const at = yield* DateTime.now;
    yield* database
      .insert(effectMoments)
      .values({
        runId,
        attemptId: last.attemptId,
        moment,
        outcome: Option.getOrNull(outcome),
        recordedAt: encodeDateTime(at),
      })
      .execute();
  });

  // A closed state sets `closedAt` to `at` or now; an open state clears it.
  const updateState = Effect.fn("RunStoreQueries.updateState")(function* (
    runId: RunId,
    state: RunState.RunState,
    at?: DateTime.Utc,
  ) {
    const closedAt = RunState.isOpen(state) ? null : encodeDateTime(at ?? (yield* DateTime.now));
    const stateJson = yield* encodeRunState(state);
    const updated = yield* database
      .update(runs)
      .set({ stateJson: stateJson, closedAt })
      .where(eq(runs.runId, runId))
      .returning({ runId: runs.runId })
      .execute();
    if (updated.length === 0) {
      return yield* RunNotFoundError.make({ runId });
    }
    switch (state._tag) {
      case "Succeeded":
        yield* recordMoment(runId, "succeeded");
        break;
      case "Canceled":
        yield* recordMoment(runId, "canceled");
        break;
      case "Failed":
        yield* recordMoment(runId, "failed");
        break;
      case "HandedOff":
        yield* recordMoment(runId, "handed_off");
        break;
    }
    if (state._tag === "AwaitingCi")
      yield* activity.appendForRun(runId, {
        event: {
          type: "run.waiting-for-checks",
          details: { pullRequest: state.handoff.pullRequest, head: state.handoff.head },
        },
        at: yield* DateTime.now,
        actor: Option.some(usineActor),
      });
    if (!RunState.isOpen(state)) {
      const { snapshot: closed, subject } = yield* snapshotWithSubject(runId);
      const closedAtTime = yield* Effect.fromOption(closed.closedAt).pipe(Effect.orDie);
      const last = closed.attempts.at(-1);
      const failure = Option.flatMap(last?.outcome ?? Option.none(), (outcome) =>
        outcome._tag === "Failed" ? Option.some(outcome.failure.message) : Option.none(),
      );
      yield* recordClosure(
        database,
        {
          repository: closed.repository,
          itemKey: closed.itemKey,
          subject,
          run: {
            id: runId,
            loop: closed.run.loop,
            state: state._tag,
            openedAt: closed.run.openedAt,
            closedAt: closedAtTime,
            outcome: Option.flatMap(closed.step.result, (result) => result.outcome),
            failure,
            attempts: closed.attempts.length,
            handoff:
              state._tag === "HandedOff"
                ? Option.some({
                    fixRun: state.fixRunId,
                    fixLoop: state.fixLoop,
                    head: state.head,
                    reason: state.reason,
                  })
                : Option.none(),
          },
        },
        FactoryDepth.make(closed.factoryDepth + 1),
      );
      yield* activity.append({
        event: closingEvent(state, closed),
        at: closedAtTime,
        actor: closingActor(state, closed),
        repository: Option.some(closed.repository),
        itemKey: Option.some(closed.itemKey),
        run: Option.some(runId),
        loop: Option.some(closed.run.loop),
        onceKey: Option.none(),
      });
    }
    yield* changedRun(runId);
  });

  const stopCiRerunWatch = (runId: RunId) =>
    database
      .delete(ciRerunWatches)
      .where(eq(ciRerunWatches.runId, runId))
      .execute()
      .pipe(Effect.asVoid);

  const resolveFailure = Effect.fn("RunStoreQueries.resolveFailure")(function* (
    runId: RunId,
    attemptId: AttemptId,
    resolution: FailureResolution,
    cause: ResolutionCause,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    yield* stopCiRerunWatch(runId);
    const resolutionJson = yield* encodeFailureResolution(resolution);
    yield* database
      .update(attempts)
      .set({ failureResolutionJson: resolutionJson })
      .where(eq(attempts.attemptId, attemptId))
      .execute();
    yield* database
      .update(runs)
      .set({ resolvedFailureAttemptId: attemptId })
      .where(eq(runs.runId, runId))
      .execute();
    if (cause === "resolved")
      yield* activity.appendForRun(runId, {
        event: { type: "run.failure-resolved", details: {} },
        at: resolution.resolvedAt,
        actor: memberActor(resolution.operator),
      });
    yield* changedAttempt(attemptId);
  });

  /** Returns how the Run's next Attempt starts if an operator retry or a restart set it, or `None`. */
  const nextStart = Effect.fn("RunStoreQueries.nextStart")(function* (runId: RunId) {
    const rows = yield* database
      .select({ nextStart: runs.nextStartJson })
      .from(runs)
      .where(eq(runs.runId, runId))
      .execute();

    return Option.fromNullishOr((yield* decodeNextStarts(rows))[0]?.nextStart);
  });

  const setNextStart = Effect.fn("RunStoreQueries.setNextStart")(function* (
    runId: RunId,
    start: Option.Option<OperatorRetryStart | StartedAfterRestart>,
  ) {
    const startJson = yield* Option.match(start, {
      onNone: () => Effect.succeed(null),
      onSome: encodeAttemptStart,
    });
    yield* database
      .update(runs)
      .set({
        nextStartJson: startJson,
      })
      .where(eq(runs.runId, runId))
      .execute();
    if (Option.isSome(start) && start.value._tag !== "AfterRestart")
      yield* activity.appendForRun(runId, {
        event: { type: "run.retried", details: { edited: start.value._tag === "EditAndRetry" } },
        at: yield* DateTime.now,
        actor: memberActor(start.value.operator),
      });
    yield* changedRun(runId);
  });

  const amend = Effect.fn("RunStoreQueries.amend")(function* (
    runId: RunId,
    context: AttemptContext,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, agent: context.agent.name });
    const agentJson = yield* encodeAgent(context.agent);
    yield* database
      .update(runs)
      .set({
        task: context.task,
        agentJson: agentJson,
      })
      .where(eq(runs.runId, runId))
      .execute();
    yield* changedRun(runId);
  });

  const updateStepResult = Effect.fn("RunStoreQueries.updateStepResult")(function* (
    runId: RunId,
    stepName: StepName,
    result: StepResult,
  ) {
    const resultJson = yield* encodeStepResult(result);
    const issues = result.facts.filter((fact) => fact._tag === "Issue");
    if (issues.length > 0 && Option.isSome(result.attemptId)) {
      const attemptId = result.attemptId.value;
      const [origin] = yield* database
        .select({ repository: runs.repository, itemKey: triggerEvents.itemKey })
        .from(runs)
        .innerJoin(triggerEvents, eq(runs.eventId, triggerEvents.eventId))
        .where(eq(runs.runId, runId))
        .execute();
      if (origin === undefined) return yield* RunNotFoundError.make({ runId });
      yield* database
        .insert(runIssues)
        .values(
          issues.map((issue) => ({
            ...origin,
            runId,
            attemptId,
            issueNumber: issue.number,
            createdAt: encodeDateTime(issue.at),
          })),
        )
        .onConflictDoNothing()
        .execute();
      yield* Effect.logInfo("Recorded issues opened by the attempt", {
        runId,
        attemptId,
        issues: issues.map(({ number }) => number),
      });
    }
    yield* database
      .update(steps)
      .set({ result: resultJson })
      .where(and(eq(steps.runId, runId), eq(steps.stepName, stepName)))
      .execute();
    yield* changedRun(runId);
  });

  const approvalExists = Effect.fn("RunStoreQueries.approvalExists")(function* (runId: RunId) {
    return (yield* database.$count(approvals, eq(approvals.runId, runId)).execute()) > 0;
  });

  const recordApproval = Effect.fn("RunStoreQueries.recordApproval")(function* (
    runId: RunId,
    approval: Event,
    source: ApprovalSource,
  ) {
    const payloadJson = yield* encodePayload(approval.payload);
    yield* database
      .insert(events)
      .values({
        eventId: approval.id,
        dedupKey: approval.dedupKey,
        payloadJson: payloadJson,
        receivedAt: encodeDateTime(approval.receivedAt),
      })
      .onConflictDoNothing()
      .execute();
    yield* database
      .insert(approvals)
      .values({
        runId,
        eventId: approval.id,
        channel: source.channel,
        approver: Option.getOrNull(source.approver),
      })
      .execute();
    yield* activity.appendForRun(runId, {
      event: { type: "run.approved", details: {} },
      at: approval.receivedAt,
      actor: memberActor(source.approver),
    });
    yield* changedRun(runId);
  });

  const createRun = Effect.fn("RunStoreQueries.createRun")(function* (
    submission: Submission,
    eventId: EventId,
    runId: RunId,
  ) {
    const candidate = alias(triggerEvents, "candidate");
    const candidateRun = alias(runs, "candidate_run");
    const ignored = alias(ignoredEvents, "ignored");
    yield* database
      .insert(ignoredEvents)
      .select(
        database
          .select({
            eventId: candidate.eventId,
            reason: sql<"superseded">`'superseded'`.as("reason"),
          })
          .from(candidate)
          .leftJoin(candidateRun, eq(candidateRun.eventId, candidate.eventId))
          .leftJoin(ignored, eq(ignored.eventId, candidate.eventId))
          .where(
            and(
              eq(candidate.loopName, submission.loop),
              eq(candidate.itemKey, submission.itemKey),
              ne(candidate.eventId, eventId),
              isNull(candidateRun.runId),
              isNull(ignored.eventId),
            ),
          ),
      )
      .onConflictDoNothing()
      .execute();
    const stateJson = yield* encodeRunState(RunState.Pending.make());
    const agentJson = yield* encodeAgent(submission.agent);
    const opened = yield* database
      .insert(runs)
      .values({
        runId,
        eventId,
        loopName: submission.loop,
        stateJson: stateJson,
        openedAt: encodeDateTime(submission.event.receivedAt),
        repository: submission.repository,
        revision: submission.revision,
        task: submission.task,
        agentJson: agentJson,
      })
      .onConflictDoNothing()
      .returning({ runId: runs.runId })
      .execute();
    yield* database
      .insert(steps)
      .values({ runId, stepName: submission.step, result: null })
      .onConflictDoNothing()
      .execute();
    if (opened.length > 0) {
      const [again] = yield* database
        .select({ requestedBy: runAgainEvents.requestedBy })
        .from(runAgainEvents)
        .where(eq(runAgainEvents.eventId, eventId))
        .execute();
      yield* activity.append({
        event: { type: "run.opened", details: { approval: submission.approval === "required" } },
        at: submission.event.receivedAt,
        actor:
          again === undefined
            ? Option.some(usineActor)
            : memberActor(Option.fromNullOr(again.requestedBy)),
        repository: Option.some(submission.repository),
        itemKey: Option.some(submission.itemKey),
        run: Option.some(runId),
        loop: Option.some(submission.loop),
        onceKey: Option.none(),
      });
    }
    yield* changedRun(runId);
  });

  const openOnItems = Effect.fn("RunStoreQueries.openOnItems")(function* (
    keys: ReadonlyArray<ItemKey>,
  ) {
    const rows = yield* database
      .select({
        itemKey: triggerEvents.itemKey,
        runId: runs.runId,
        loop: triggerEvents.loopName,
        itemMode: triggerEvents.itemMode,
        state: runs.stateJson,
      })
      .from(triggerEvents)
      .innerJoin(runs, eq(runs.eventId, triggerEvents.eventId))
      .where(and(inArray(triggerEvents.itemKey, keys), openState))
      .orderBy(desc(runs.openedAt), desc(runs.runId))
      .execute();
    return yield* decodeOpenRuns(rows);
  });

  const blockingRun = Effect.fn("RunStoreQueries.blockingRun")(function* (itemKey: ItemKey) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    return yield* openOnItems([itemKey]);
  });

  /** Returns the newest Run of `loop` on the Item, open or closed. */
  const newestRun = Effect.fn("RunStoreQueries.newestRun")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const rows = yield* database
      .select({ runId: runs.runId, tag: storedStateTag })
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .where(and(eq(triggerEvents.loopName, loop), eq(triggerEvents.itemKey, itemKey)))
      .orderBy(desc(runs.openedAt))
      .limit(1)
      .execute();
    return yield* decodeNewestRun(rows);
  });

  const runIdsToDrive = Effect.fn("RunStoreQueries.runIdsToDrive")(function* () {
    const waiting: RunState.RunState["_tag"] = "Waiting";
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .where(and(openState, ne(storedStateTag, waiting), ne(storedStateTag, "AwaitingCi")))
      .execute();

    return (yield* decodeRunIds(rows)).map(({ runId }) => runId);
  });

  const awaitingCiRuns = Effect.fn("RunStoreQueries.awaitingCiRuns")(function* () {
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .where(eq(storedStateTag, "AwaitingCi"))
      .execute();
    return yield* decodeRunIds(rows);
  });

  return {
    snapshot,
    createRun,
    updateState,
    recordMoment,
    nextStart,
    setNextStart,
    amend,
    updateStepResult,
    resolveFailure,
    recordApproval,
    approvalExists,
    blockingRun,
    openOnItems,
    newestRun,
    runIdsToDrive,
    awaitingCiRuns,
    stopCiRerunWatch,
  } as const;
};
