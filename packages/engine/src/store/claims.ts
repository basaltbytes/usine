import { type Agent, sameAgent } from "@usine/core/agent";
import { ChangeBus } from "@usine/core/changes";
import { EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CycleGeneration } from "@usine/core/cycle-budget";
import type { PullRequestSize } from "@usine/core/pull-request";
import { RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import * as RunState from "@usine/core/run/state";
import { type Brand, DateTime, Effect, Equal, Match, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { PullRequestSizes } from "../cycle-budget/model.ts";
import { RunDatabase } from "../database/database.ts";
import { reopeningOf, runIdFor, Submission } from "../engine/submission.ts";
import {
  Claimed,
  CycleBlocked,
  Ignored,
  Queued,
  type RevokeScope,
  SubmissionResult,
  Suppressed,
} from "@usine/core/run/submission";
import { RunOperationRejectedError, RunRetryBlockedError } from "../engine/error.ts";
import { type RunAgainRequest, runAgainSubmission } from "../engine/run-again.ts";
import {
  cameBack,
  conflictingRun,
  holdsForConfiguration,
  resightEvent,
  suppressionDecision,
  type Settlement,
} from "../engine/lifecycle.ts";
import { savedSettings } from "../trigger-condition.ts";
import { persistence } from "./codec.ts";
import { type RunQueries, runTransaction } from "./queries/queries.ts";
import { decisionFields, queueQueries, type QueuedEvents } from "./queries/queue.ts";
import { TranscriptCodec } from "./transcript/codec.ts";

const OptionalRunId = Schema.Option(RunId).pipe(
  Schema.withConstructorDefault(Effect.succeed(Option.none<RunId>())),
);

/** The result of recording an Event, with the Run it opened and the unstarted Run it superseded. */
export class Claim extends Schema.Class<Claim, Brand.Brand<"@usine/engine/store/store/Claim">>(
  "@usine/engine/internal/Claim",
)({
  result: SubmissionResult,
  /** The Run that this claim opened, not yet driven; `None` for a joined Run. */
  openedRun: OptionalRunId,
  supersededRun: OptionalRunId,
}) {}

/** Returns the `RunStore` operations that record and claim Events and open or revoke their Runs. */
export const claimOperations = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const digests = yield* Digest.Digest;
  const codec = yield* TranscriptCodec;
  const inTransaction = runTransaction(database, bus, codec);
  const queries = queueQueries(database);
  const sizes = yield* PullRequestSizes;

  /**
   * Reads the pull request's size from the Item's projection. Returns `None` without one, and for a
   * Submission without a cycle limit, whose Run has no reservation to record a size on.
   */
  const projectedSize = Effect.fn("RunStore.projectedSize")(function* (
    tx: RunQueries,
    { itemKey, cycleLimit }: Submission,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    if (Option.isNone(cycleLimit)) return Option.none<PullRequestSize>();
    const item = yield* tx.cycles.observedItem(itemKey);
    return Option.flatMap(item, sizes.read);
  });

  /**
   * Opens the Submission's Run as `runId` unless the Item's cycle budget is used up. The Run's
   * reservation records `observed`, even if it's `None`, or without the argument the size in the
   * Item's projection.
   */
  const admitRun = Effect.fn("RunStore.admitRun")(function* (
    tx: RunQueries,
    submission: Submission,
    runId: RunId,
    observed?: Option.Option<PullRequestSize>,
  ) {
    const blocked = yield* tx.cycles.admit(submission);
    if (Option.isSome(blocked))
      return CycleBlocked.make({ eventId: submission.event.id, ask: blocked.value });
    yield* tx.createRun(submission, submission.event.id, runId);
    const size = observed ?? (yield* projectedSize(tx, submission));
    yield* tx.cycles.reserve(submission, runId, size);
    return Claimed.make({ eventId: submission.event.id, runId });
  });

  const openRun = Effect.fn("RunStore.openRun")(function* (
    tx: RunQueries,
    submission: Submission,
    runId: RunId,
    supersededRun: Option.Option<RunId> = Option.none(),
    observed?: Option.Option<PullRequestSize>,
  ) {
    const result = yield* admitRun(tx, submission, runId, observed);
    return Claim.make({
      result,
      openedRun: result._tag === "Claimed" ? Option.some(runId) : Option.none(),
      supersededRun,
    });
  });

  const runIdOf = (submission: Submission) =>
    runIdFor(submission).pipe(Effect.provideService(Digest.Digest, digests));

  /** Returns the Event's Run or ignore reason, or `None` if the Event isn't claimed yet. */
  const settlementOf = Effect.fn("RunStore.settlementOf")(function* (
    tx: RunQueries,
    eventId: EventId,
  ) {
    const owner = (yield* tx.runForEvent(eventId))[0];
    if (owner !== undefined) {
      const run = (yield* tx.snapshot(owner.runId)).run;
      return Option.some<Settlement>({ _tag: "Owned", run });
    }
    const ignored = (yield* tx.ignoredEvent(eventId))[0];
    return ignored === undefined
      ? Option.none<Settlement>()
      : Option.some<Settlement>({ _tag: "Ignored", reason: ignored.reason });
  });

  /**
   * Returns the Loop's newest Run on the Item if a Run of `agent` would fail the same way it did,
   * on its Agent's configuration, or `None`.
   */
  const configurationHold = Effect.fn("RunStore.configurationHold")(function* (
    tx: RunQueries,
    submission: Submission,
    agent: Agent,
  ) {
    const [newest] = yield* tx.newestRun(submission.loop, submission.itemKey);
    if (newest?.tag !== "Failed") return Option.none<RunId>();
    const snapshot = yield* tx.snapshot(newest.runId);
    if (!holdsForConfiguration(snapshot, agent)) return Option.none<RunId>();
    yield* Effect.logInfo(
      "The Loop's last Run on the Item failed on its Agent's configuration, and the Agent is unchanged; no Run opens",
      {
        eventId: submission.event.id,
        heldBy: newest.runId,
        loop: submission.loop,
        itemKey: submission.itemKey,
        agent: agent.name,
        model: agent.brain.model,
      },
    );
    return Option.some(newest.runId);
  });

  /**
   * Refreshes the item mode and the Loop's worker targets on a new sighting. If the Agent changed,
   * also save its other settings so a configuration hold can clear.
   */
  const withSightedAgent = Effect.fn("RunStore.withSightedAgent")(function* (
    tx: RunQueries,
    recorded: Submission,
    sighted: Submission,
  ) {
    const fields = { loop: recorded.loop, itemKey: recorded.itemKey, eventId: recorded.event.id };
    yield* Effect.annotateCurrentSpan(fields);
    const agentChanged = !sameAgent(recorded.agent, sighted.agent);
    const modeChanged = !Equal.equals(recorded.itemMode, sighted.itemMode);
    const workersChanged = !Equal.equals(recorded.loopWorkers, sighted.loopWorkers);
    if (!agentChanged && !modeChanged && !workersChanged) return recorded;
    const refreshed = Submission.make({
      ...recorded,
      ...(agentChanged
        ? savedSettings(sighted)
        : { itemMode: sighted.itemMode, loopWorkers: sighted.loopWorkers }),
    });
    yield* tx.recordSettings(refreshed);
    if (modeChanged)
      yield* Effect.logInfo("A new sighting changed the queued event's item access", {
        ...fields,
        previous: Option.getOrNull(recorded.itemMode),
        current: Option.getOrNull(sighted.itemMode),
      });
    if (workersChanged)
      yield* Effect.logInfo(
        "A new sighting changed the worker targets of the queued event's loop",
        {
          ...fields,
          previous: Option.getOrElse(recorded.loopWorkers, () => "any" as const),
          current: Option.getOrElse(sighted.loopWorkers, () => "any" as const),
        },
      );
    if (agentChanged)
      yield* Effect.logInfo("A new sighting changed the queued event's agent", {
        ...fields,
        agent: refreshed.agent.name,
        model: refreshed.agent.brain.model,
      });
    return refreshed;
  });

  /**
   * Claims a recorded Event that has no Run and wasn't ignored: keeps it waiting during a
   * suppression or a configuration hold, queues it, or opens its Run as `runId`. `sighted` is the
   * submission just received, whose Agent the hold compares and whose settings replace the
   * recorded ones when the Agent changed after the hold.
   */
  const claimEvent = Effect.fn("RunStore.claimEvent")(function* (
    tx: RunQueries,
    recorded: Submission,
    runId: RunId,
    sighted: Submission,
  ) {
    if (!(yield* tx.cycles.isCurrentEvent(recorded))) {
      return Claim.make({
        result: Ignored.make({ eventId: recorded.event.id, reason: "superseded" }),
      });
    }
    const suppression = yield* tx.loopItems.suppression(recorded.loop, recorded.itemKey);
    if (Option.isSome(suppression)) {
      const decision = suppressionDecision(suppression.value, recorded.event.id);
      const fields = {
        eventId: recorded.event.id,
        suppressedBy: suppression.value.runId,
        loop: recorded.loop,
        itemKey: recorded.itemKey,
      };
      switch (decision._tag) {
        case "SuppressFrom":
          yield* tx.loopItems.suppressFrom(recorded.loop, recorded.itemKey, recorded.event.id);
          yield* Effect.logInfo(
            "First Item state after the Agent stopped for the operator; it waits for the operator",
            fields,
          );
          return Claim.make({
            result: Suppressed.make({ eventId: recorded.event.id, runId: suppression.value.runId }),
          });
        case "Suppress":
          yield* Effect.logInfo(
            "Item unchanged since the Agent stopped for the operator; no Run opens",
            fields,
          );
          return Claim.make({
            result: Suppressed.make({ eventId: recorded.event.id, runId: suppression.value.runId }),
          });
        case "Lift":
          yield* tx.loopItems.lift(recorded.loop, recorded.itemKey);
          yield* Effect.logInfo(
            "Item changed after the Agent stopped for the operator; the Loop acts on its new state",
            fields,
          );
      }
    }
    const held = yield* configurationHold(tx, recorded, sighted.agent);
    if (Option.isSome(held))
      return Claim.make({
        result: Suppressed.make({ eventId: recorded.event.id, runId: held.value }),
      });
    const opening = yield* withSightedAgent(tx, recorded, sighted);
    const decision = yield* tx.admission(opening, "sighting");
    yield* Effect.logInfo("Event claim decided", {
      eventId: opening.event.id,
      decision: decision._tag,
      ...decisionFields(decision),
      loop: opening.loop,
      itemKey: opening.itemKey,
    });
    switch (decision._tag) {
      case "BehindOwnRun":
        return Claim.make({ result: Queued.make({ eventId: opening.event.id }) });
      case "BehindRun":
      case "BehindReader":
      case "BehindWriter": {
        const ask = yield* tx.cycles.admit(opening);
        return Claim.make({
          result: Option.isSome(ask)
            ? CycleBlocked.make({ eventId: opening.event.id, ask: ask.value })
            : Queued.make({ eventId: opening.event.id }),
        });
      }
      case "SupersedeRun":
        yield* tx.updateState(decision.runId, decision.state);
        return yield* openRun(tx, opening, runId, Option.some(decision.runId));
      case "OpenRun":
        return yield* openRun(tx, opening, runId);
    }
  });

  const recordAndClaim = Effect.fn("RunStore.recordAndClaim")(function* (
    submission: Submission,
    requestedRunId: RunId,
  ) {
    yield* Effect.annotateCurrentSpan({
      eventId: submission.event.id,
      runId: requestedRunId,
      loop: submission.loop,
      itemKey: submission.itemKey,
    });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const recorded = yield* tx.recordTriggerEvent(submission);
        const previous = yield* tx.loopItems.sighted(
          recorded.loop,
          recorded.itemKey,
          recorded.event.id,
        );
        // After a reopening, later sightings of the trigger's Event join the newest reopening.
        const newestReopening = yield* tx.newestReopening(recorded.event.id);
        const current = Option.getOrElse(newestReopening, () => ({
          submission: recorded,
          reopening: 0,
        }));
        const eventId = current.submission.event.id;
        const settled = yield* settlementOf(tx, eventId);
        if (Option.isNone(settled)) {
          return yield* claimEvent(
            tx,
            current.submission,
            current.reopening === 0 ? requestedRunId : yield* runIdOf(current.submission),
            submission,
          );
        }
        const decision = resightEvent(settled.value, cameBack(previous, recorded.event.id));
        switch (decision._tag) {
          case "JoinRun":
            yield* Effect.logInfo("Event joined its existing Run", {
              eventId,
              runId: decision.run.id,
              state: decision.run.state._tag,
            });
            return Claim.make({ result: Claimed.make({ eventId, runId: decision.run.id }) });
          case "StayIgnored":
            yield* Effect.logInfo("Event remains ignored", { eventId, reason: decision.reason });
            return Claim.make({ result: Ignored.make({ eventId, reason: decision.reason }) });
          case "ReopenEvent": {
            const reopening = current.reopening + 1;
            const reopened = yield* tx.recordTriggerEvent(
              reopeningOf(submission, recorded.event.dedupKey, reopening),
              Option.some({ eventId: recorded.event.id, reopening }),
            );
            yield* Effect.logInfo(
              "The Item came back to the state of an Event no Attempt worked on; it opens again",
              {
                eventId,
                settled: settled.value._tag,
                reopenedEventId: reopened.event.id,
                reopening,
              },
            );
            const admittedRunId = yield* runIdOf(reopened);
            return yield* claimEvent(tx, reopened, admittedRunId, submission);
          }
        }
      }),
    );
  }, persistence("submit event"));

  const runAgain = Effect.fn("RunStore.runAgain")(function* (
    runId: RunId,
    request: RunAgainRequest,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, agent: request.context.agent.name });
    const receivedAt = yield* DateTime.now;
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.snapshot(runId);
        const { loop } = current.run;
        const { itemKey } = current;
        if (!RunState.operatorActions(current.run.state).runAgain) {
          yield* Effect.logInfo("Run again rejected; only a succeeded or canceled Run runs again", {
            runId,
            state: current.run.state._tag,
          });
          return yield* RunOperationRejectedError.make({
            runId,
            operation: "runAgain",
            state: current.run.state._tag,
          });
        }
        const open = yield* tx.blockingRun(itemKey);
        const blocking = conflictingRun({ loop, itemMode: request.itemMode }, open);
        if (blocking !== undefined) {
          yield* Effect.logInfo("Run again rejected; another Run is open on the Item", {
            runId,
            openRunId: blocking.runId,
            openLoop: blocking.loop,
            loop,
            itemKey,
          });
          return yield* RunRetryBlockedError.make({
            runId,
            openRunId: blocking.runId,
            openLoop: blocking.loop,
            message: `Run ${runId} cannot run again: run ${blocking.runId} of loop "${blocking.loop}" is open on the same item. Cancel run ${blocking.runId}, or try again after it closes.`,
          });
        }
        const reopenedEvent = yield* tx.reopenedEvent(current.event.id);
        const trigger = Option.getOrElse(reopenedEvent, () => ({
          eventId: current.event.id,
          dedupKey: current.event.dedupKey,
        }));
        const newestReopening = yield* tx.newestReopening(trigger.eventId);
        const reopening = Option.match(newestReopening, {
          onNone: () => 1,
          onSome: (newest) => newest.reopening + 1,
        });
        const cycleBudget = yield* tx.cycles.get(itemKey);
        const generation = Option.match(cycleBudget, {
          onNone: () => CycleGeneration.make(0),
          onSome: (budget) => budget.generation,
        });
        const again = runAgainSubmission(current, request, {
          trigger: trigger.dedupKey,
          reopening,
          generation,
          receivedAt,
        });
        // Not recorded as a sighting, so a later poll of the unchanged Item finds the new Run
        // through the reopening.
        const recorded = yield* tx.recordTriggerEvent(
          again,
          Option.some({ eventId: trigger.eventId, reopening }),
        );
        yield* tx.recordRunAgain(
          recorded.event.id,
          RunAgain.make({ from: runId, requestedBy: request.requestedBy }),
        );
        const admittedRunId = yield* runIdOf(recorded);
        const result = yield* admitRun(tx, recorded, admittedRunId);
        yield* Effect.logInfo(
          "Run again decided",
          Match.valueTags(result, {
            Claimed: ({ runId: openedRunId }) => ({
              runId,
              eventId: recorded.event.id,
              reopening,
              decision: "OpenRun",
              openedRunId,
              requestedBy: Option.getOrElse(request.requestedBy, () => "none"),
            }),
            CycleBlocked: ({ ask }) => ({
              runId,
              eventId: recorded.event.id,
              reopening,
              decision: "CycleBlocked",
              askId: ask.id,
              requestedBy: Option.getOrElse(request.requestedBy, () => "none"),
            }),
          }),
        );
        return result;
      }),
    );
  }, persistence("run again"));

  const revoke = Effect.fn("RunStore.revoke")(function* (
    loop: LoopName,
    itemKey: ItemKey,
    scope: RevokeScope = "all",
  ) {
    yield* Effect.annotateCurrentSpan({ loop, itemKey, scope });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.loopItems.unmatched(loop, itemKey);
        const storedRuns = yield* tx.revokeUnstarted(loop, itemKey, scope);
        for (const row of storedRuns) {
          const current = yield* tx.snapshot(row.runId);
          if (RunState.isUnstarted(current.run.state)) {
            yield* tx.updateState(row.runId, RunState.revoke(current.run.state));
          }
        }
        return storedRuns.map((row) => row.runId);
      }),
    );
  }, persistence("revoke run"));

  const revokeQueued = Effect.fn("RunStore.revokeQueued")(function* (queued: QueuedEvents) {
    const { loop, itemKey, event } = queued.submission;
    yield* Effect.annotateCurrentSpan({ loop, itemKey, eventId: event.id });
    // Not recorded as a sighting, because the trigger can still submit this Event from a fetch
    // made before the closing Run changed the Item.
    return yield* queries.revokeQueued(loop, itemKey, queued.eventIds);
  }, persistence("revoke queued events"));

  const claimQueued = Effect.fn("RunStore.claimQueued")(function* (
    submission: Submission,
    runId: RunId,
    size?: Option.Option<PullRequestSize>,
  ) {
    const fields = {
      loop: submission.loop,
      itemKey: submission.itemKey,
      eventId: submission.event.id,
      runId,
    };
    yield* Effect.annotateCurrentSpan(fields);
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const existing = yield* tx.runForEvent(submission.event.id);
        if (existing[0] !== undefined) {
          yield* Effect.logInfo("Queued Event already opened its Run", {
            eventId: submission.event.id,
            runId: existing[0].runId,
          });
          return Option.none<RunId>();
        }
        if ((yield* tx.ignoredEvent(submission.event.id)).length > 0) {
          yield* Effect.logInfo("Queued event was ignored during recheck", fields);
          return Option.none<RunId>();
        }
        const suppression = yield* tx.loopItems.suppression(submission.loop, submission.itemKey);
        if (Option.isSome(suppression)) {
          yield* Effect.logInfo("Queued event waits for the operator to lift the suppression", {
            ...fields,
            suppressedBy: suppression.value.runId,
          });
          return Option.none<RunId>();
        }
        const held = yield* configurationHold(tx, submission, submission.agent);
        if (Option.isSome(held)) return Option.none<RunId>();
        if (!(yield* tx.cycles.isCurrentEvent(submission))) {
          yield* Effect.logInfo("Queued event belongs to a previous cycle generation", fields);
          return Option.none<RunId>();
        }
        const newest = yield* tx.queuedOn(submission.loop, submission.itemKey);
        if (Option.isNone(newest) || newest.value.submission.event.id !== submission.event.id) {
          yield* Effect.logInfo("A newer event replaced the queued event during recheck", {
            eventId: submission.event.id,
          });
          return Option.none<RunId>();
        }
        yield* tx.recordSettings(submission);
        const decision = yield* tx.admission(submission, "queue");
        if (decision._tag !== "OpenRun") {
          yield* Effect.logInfo("Queued event still waits for item access after recheck", {
            ...fields,
            decision: decision._tag,
            ...decisionFields(decision),
          });
          return Option.none<RunId>();
        }
        return (yield* openRun(tx, submission, runId, Option.none(), size)).openedRun;
      }),
    );
  }, persistence("claim queued event"));

  return { recordAndClaim, claimQueued, runAgain, revoke, revokeQueued } as const;
});
