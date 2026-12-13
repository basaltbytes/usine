import type { WorkflowRerun } from "@usine/core/ci";
import { canonicalRepositoryName, type CommitSha } from "@usine/core/repository";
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
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { ApprovalSource } from "@usine/core/run/approval";
import type { StepName } from "@usine/core/step";
import * as RunState from "@usine/core/run/state";
import type { StepResult } from "@usine/core/step/result";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { jsonEach, jsonExtract, jsonSet } from "../../database/dialect.ts";
import type { RunDatabaseClient } from "../../database/database.ts";
import {
  approvals,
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
import { attemptQueries } from "./attempts.ts";
import { eventQueries } from "./events.ts";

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
  approvalReason: triggerEvents.approvalReason,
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

const storedStateTag = jsonExtract(runs.stateJson, "$._tag");
export const openState = inArray(storedStateTag, [...RunState.OPEN_STATE_TAGS]);
export const unstartedState = inArray(storedStateTag, [...RunState.UNSTARTED_STATE_TAGS]);

/** Returns the Run row queries that run on the caller's transaction. */
export const runQueries = (database: RunDatabaseClient, record?: RecordChange) => {
  const { changedRun, changedAttempt } = changeRecorder(database, record);
  const { attemptRows } = attemptQueries(database, record);
  const { eventRouteByRun } = eventQueries(database);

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
      eventRouteByRun(runId),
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
      approvalReason: Option.fromNullishOr(storedRun.approvalReason),
      lane: Option.fromNullishOr(storedRun.lane),
      runAgain: runAgainFromRow(storedRun),
      repository: storedRun.repository,
      revision: storedRun.revision,
      task: storedRun.task,
      agent: storedRun.agent,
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
    if (!RunState.isOpen(state)) {
      const { snapshot: closed, subject } = yield* snapshotWithSubject(runId);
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
            closedAt: yield* Effect.fromOption(closed.closedAt).pipe(Effect.orDie),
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
    }
    yield* changedRun(runId);
  });

  const resolveFailure = Effect.fn("RunStoreQueries.resolveFailure")(function* (
    runId: RunId,
    attemptId: AttemptId,
    resolution: FailureResolution,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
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
    yield* database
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
      .execute();
    yield* database
      .insert(steps)
      .values({ runId, stepName: submission.step, result: null })
      .onConflictDoNothing()
      .execute();
    yield* changedRun(runId);
  });

  const blockingRun = Effect.fn("RunStoreQueries.blockingRun")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .where(and(eq(triggerEvents.loopName, loop), eq(triggerEvents.itemKey, itemKey), openState))
      .orderBy(desc(runs.openedAt))
      .limit(1)
      .execute();
    return yield* decodeRunIds(rows);
  });

  /** Returns the newest Run of `loop` on the Item, open or closed. */
  const newestRun = Effect.fn("RunStoreQueries.newestRun")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .where(and(eq(triggerEvents.loopName, loop), eq(triggerEvents.itemKey, itemKey)))
      .orderBy(desc(runs.openedAt))
      .limit(1)
      .execute();
    return yield* decodeRunIds(rows);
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

  // Keep the original failure and its closure event intact while watching the same head again.
  const watchCiRerun = Effect.fn("RunStoreQueries.watchCiRerun")(function* (
    { repository, workflowRunId }: WorkflowRerun,
    head: CommitSha,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const timeout = jsonExtract(runs.stateJson, "$.unfinishedCi.timeoutSeconds");
    const watched = yield* database
      .update(runs)
      .set({
        stateJson: jsonSet(runs.stateJson, [["$.ciRerunUntil", sql`${now} + 1000 * ${timeout}`]]),
      })
      .where(
        and(
          eq(storedStateTag, "Failed"),
          sql`lower(${runs.repository}) = ${canonicalRepositoryName(repository)}`,
          eq(jsonExtract(runs.stateJson, "$.unfinishedCi.head"), head),
          sql`${workflowRunId} in (select value from ${jsonEach(runs.stateJson, "$.incompleteWorkflowRunIds")})`,
          sql`${runs.resolvedFailureAttemptId} is not (select ${attempts.attemptId} from ${attempts}
          where ${attempts.runId} = ${runs.runId} order by ${attempts.attemptNumber} desc limit 1)`,
        ),
      )
      .returning({ runId: runs.runId })
      .execute();
    yield* Effect.logInfo("Registered CI waits for the workflow rerun", {
      repository,
      workflowRunId,
      head,
      runIds: watched.map(({ runId }) => runId),
    });
  });

  const awaitingCiRuns = Effect.fn("RunStoreQueries.awaitingCiRuns")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .where(sql`${storedStateTag} = 'AwaitingCi' or
        (${storedStateTag} = 'Failed' and ${jsonExtract(runs.stateJson, "$.ciRerunUntil")} >= ${now})`)
      .execute();
    return rows;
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
    newestRun,
    runIdsToDrive,
    awaitingCiRuns,
    watchCiRerun,
  } as const;
};
