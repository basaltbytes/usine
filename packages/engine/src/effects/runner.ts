import { startEffectsOwner } from "../engine/lifecycle.ts";
import { retryingStore } from "../engine/store-retry.ts";
import { ChangeBus } from "@usine/core/changes";
import { InstanceId } from "@usine/core/instance";
import { CommitSha } from "@usine/core/repository";
import { LoopName } from "@usine/core/loop";
import { type AttemptId } from "@usine/core/attempt";
import {
  type BindingContext,
  BoundEffect,
  type EffectContext,
  EffectKey,
  type EffectOrigin,
  EffectRefusedError,
} from "@usine/core/effect";
import { IssueNumber, type ItemKey, ItemRef, PullRequestNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { RunId } from "@usine/core/run";
import { openedIssues } from "@usine/core/step/result";
import { and, asc, desc, eq, ne, getColumns, inArray, isNull } from "drizzle-orm";
import {
  Array as Arr,
  type Brand,
  Cause,
  Context,
  DateTime,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Predicate,
  RcMap,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { durableWorker } from "./workers.ts";
import { RunDatabase } from "../database/database.ts";
import {
  effectApplications as table,
  effectMoments as moments,
  runs,
  triggerEvents,
} from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import type { RunSnapshot } from "../run-reader/model.ts";
import { StepOutputStore } from "../step-outputs/store.ts";
import { RunStore } from "../store/store.ts";
import { LoopEffects, type PreparedEffect, type TemplateRun } from "./host.ts";

export class EffectNotRetryable extends Schema.TaggedError<
  EffectNotRetryable,
  Brand.Brand<"EffectNotRetryable">
>()("EffectNotRetryable", { applicationId: Schema.Int, state: Schema.String }) {}

export const templateRun = (snapshot: RunSnapshot, attempt: AttemptId): TemplateRun => {
  const { run, repository, event, itemKey } = snapshot;
  const result =
    snapshot.attempts.find((value) => value.id === attempt)?.result ?? snapshot.step.result;
  const fact = Option.flatMap(result, (value) =>
    Option.fromUndefinedOr(value.facts.find((entry) => entry._tag === "PullRequest")),
  );
  const state = run.state;
  return {
    id: run.id,
    loop: run.loop,
    attempt,
    repository,
    event,
    itemKey,
    pullRequest:
      state._tag === "AwaitingCi"
        ? Option.some(state.handoff.pullRequest)
        : Option.map(fact, (value) => PullRequestNumber.make(value.number)),
    handoff:
      state._tag === "HandedOff"
        ? Option.some({
            fixRun: state.fixRunId,
            fixLoop: state.fixLoop,
            head: state.head,
            reason: state.reason,
          })
        : Option.none(),
    openedIssues: Option.match(result, { onNone: () => [], onSome: openedIssues }),
  };
};

// These fields are fixed when the moment expands. A retry never consults the current loop.
const RecordedContext = Schema.Struct({
  instance: InstanceId,
  item: Schema.OptionFromOptionalKey(ItemRef),
  pullRequest: Schema.OptionFromOptionalKey(PullRequestNumber),
  handoff: Schema.OptionFromOptionalKey(
    Schema.Struct({
      fixRun: RunId,
      fixLoop: LoopName,
      head: CommitSha,
      reason: Schema.String,
    }),
  ),
  // Contexts recorded before `openedIssues` existed lack the key.
  openedIssues: Schema.Array(IssueNumber).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
const interrupted = "Delivery was interrupted and may have applied";
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const refused = (message: string) => EffectRefusedError.make({ message });
const encodingRefusal = Effect.mapError(() => refused("Could not encode the effect context"));
const storage = Effect.mapError((cause: unknown) =>
  EnginePersistenceError.make({ operation: "record an effect application", cause }),
);
const asRefusal = Effect.mapError((error: EnginePersistenceError) =>
  refused(`Could not ${error.operation}`),
);

type ApplicationRow = typeof table.$inferSelect;
type MomentRow = typeof moments.$inferSelect & Pick<ApplicationRow, "repository">;
export type AppliedEffects = Array<ApplicationRow>;
const canResumeStart = (row: ApplicationRow, snapshot: RunSnapshot) =>
  row.moment === "start" &&
  row.reverts === null &&
  snapshot.run.state._tag === "Running" &&
  snapshot.attempts.at(-1)?.id === row.attemptId;

const makeRunner = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const host = yield* LoopEffects;
  const store = yield* RunStore;
  const outputs = yield* StepOutputStore;
  const digests = yield* Digest.Digest;
  // `attemptId` delivers the effect. The key has the Attempt of `context`, which a replacement
  // Attempt can share with the one that a restart cut.
  const values = Effect.fn("EffectRunner.prepare")(function* (
    attemptId: AttemptId,
    prepared: PreparedEffect,
    context: BindingContext,
    origin: EffectOrigin,
    deferred: boolean,
  ) {
    const {
      bound: { effect, target, args },
      idempotent,
      refusal,
    } = prepared;
    const {
      run: { id: runId, attempt: owner, loop: loopName },
      moment,
      workRepository: repository,
    } = context;
    const outcome = Option.getOrNull(context.outcome);
    const digest = yield* digests.digest(
      Digest.sha256,
      new TextEncoder().encode(jsonKey([runId, owner, moment, outcome, effect, args])),
    );
    const targetJson = Option.isSome(target)
      ? yield* Schema.encodeEffect(ItemRef)(target.value)
      : null;
    const startedAt = yield* now;
    return {
      applicationKey: EffectKey.make(Hex.encode(digest)),
      runId,
      attemptId,
      loopName,
      repository,
      effect,
      origin,
      moment,
      outcome,
      targetKey: Option.getOrNull(Option.map(target, (item) => item.key)),
      targetJson,
      contextJson: yield* Schema.encodeEffect(RecordedContext)(context),
      argsJson: args,
      deferred,
      idempotent,
      startedAt,
      ...Option.match(refusal, {
        onSome: (failure) => ({ state: "unbound" as const, failure, endedAt: startedAt }),
        onNone: () => ({ state: deferred ? ("pending" as const) : ("applying" as const) }),
      }),
    };
  }, encodingRefusal);
  const latest = (key: EffectKey) =>
    database
      .select()
      .from(table)
      .where(eq(table.applicationKey, key))
      .orderBy(desc(table.applicationId))
      .limit(1)
      .execute()
      .pipe(Effect.map(Arr.head), storage);
  const insert = Effect.fn("EffectRunner.insert")(function* (entry: typeof table.$inferInsert) {
    const [row] = yield* database.insert(table).values(entry).returning().execute();
    if (row === undefined) return yield* Effect.fail("No application ID");
    return row;
  }, storage);
  const publish = Effect.fn("EffectRunner.publish")(function* (
    row: ApplicationRow,
    state: "failed" | "unbound" | "applied",
    failure: Option.Option<string>,
  ) {
    const audience = { _tag: "Repository", repository: row.repository } as const;
    yield* bus.publish([
      { audience, target: { kind: "run", id: row.runId } },
      { audience, target: { kind: "attempt", id: row.attemptId } },
      { audience, target: { kind: "attention", id: row.applicationKey } },
    ]);
    yield* Effect.logInfo("Effect application ended", {
      key: row.applicationKey,
      runId: row.runId,
      effect: row.effect,
      moment: row.moment,
      state,
      failure,
    });
  });
  const end = Effect.fn("EffectRunner.end")(function* (
    row: ApplicationRow,
    failure: Option.Option<string>,
  ) {
    const endedAt = yield* now;
    const state = Option.isSome(failure) ? "failed" : "applied";
    const changed = yield* database.transaction((tx) =>
      Effect.gen(function* () {
        const [updated] = yield* tx
          .update(table)
          .set({ state, failure: Option.getOrNull(failure), endedAt })
          .where(
            and(
              eq(table.applicationId, row.applicationId),
              inArray(table.state, ["pending", "applying"]),
            ),
          )
          .returning({ id: table.applicationId })
          .execute();
        if (updated === undefined) return false;
        if (row.reverts !== null && state === "applied")
          yield* tx
            .update(table)
            .set({ state: "reverted" })
            .where(eq(table.applicationId, row.reverts))
            .execute();
        return true;
      }),
    );
    if (changed) yield* publish(row, state, failure);
    else
      yield* Effect.logInfo("Skipped an already ended effect application", {
        runId: row.runId,
        applicationId: row.applicationId,
      });
  }, storage);
  const readOutputs = Effect.fn("EffectRunner.outputs")(
    function* (run: TemplateRun) {
      const refs = yield* outputs.list(run.itemKey, Option.none());
      const bodies = yield* Effect.forEach(
        refs.filter((ref) => ref.attemptId === run.attempt),
        (ref) => outputs.read(run.attempt, ref.name),
      );
      return Arr.getSomes(bodies);
    },
    Effect.mapError(() => refused("Could not read the attempt's outputs")),
  );
  const recordInterruption = Effect.fn("EffectRunner.recordInterruption")(function* (
    row: ApplicationRow,
  ) {
    const fields = { runId: row.runId, applicationId: row.applicationId, moment: row.moment };
    yield* Effect.annotateCurrentSpan(fields);
    if (row.idempotent && row.deferred) {
      yield* database
        .update(table)
        .set({ state: "pending" })
        .where(and(eq(table.applicationId, row.applicationId), eq(table.state, "applying")))
        .execute()
        .pipe(storage);
      return yield* Effect.logInfo("Requeued interrupted effect", fields);
    }
    if (row.idempotent && row.moment === "start") {
      const snapshot = yield* store.snapshot(row.runId);
      if (canResumeStart(row, snapshot))
        return yield* Effect.logInfo("Left interrupted start effect for startup recovery", fields);
    }
    yield* end(row, Option.some(interrupted));
  });
  const invoke = Effect.fn("EffectRunner.invoke")(function* (
    row: ApplicationRow,
    run: TemplateRun,
    context: BindingContext,
    restore: typeof Effect.interruptible,
  ) {
    yield* Effect.annotateCurrentSpan({
      runId: row.runId,
      applicationId: row.applicationId,
      effect: row.effect,
      moment: row.moment,
    });
    const bound = BoundEffect.make({
      effect: row.effect,
      args: row.argsJson,
      target: Schema.decodeUnknownOption(ItemRef)(row.targetJson),
    });
    const request: EffectContext = {
      ...context,
      key: row.applicationKey,
      outputs: readOutputs(run),
    };
    const call = Effect.suspend(() => host.apply(bound, request, row.reverts !== null));
    return yield* restore(call).pipe(
      Effect.onInterrupt(() =>
        recordInterruption(row).pipe(
          retryingStore(row.runId, "record an interrupted delivery"),
          Effect.catch((error) =>
            Effect.logError("Could not record interrupted delivery", {
              applicationId: row.applicationId,
              error,
            }),
          ),
        ),
      ),
      Effect.catchDefect((defect) =>
        Effect.logError("Effect handler crashed", {
          applicationId: row.applicationId,
          runId: row.runId,
          effect: row.effect,
          defect,
        }).pipe(Effect.andThen(Effect.fail(refused(`The handler for ${row.effect} crashed`)))),
      ),
      Effect.result,
    );
  });
  const finish = (row: ApplicationRow, result: Result.Result<void, EffectRefusedError>) =>
    end(
      row,
      Option.map(Result.getFailure(result), (error) => error.message),
    ).pipe(retryingStore(row.runId, "record the result of an effect"));
  const deliver = Effect.fn("EffectRunner.deliver")(function* (
    row: ApplicationRow,
    run: TemplateRun,
    context: BindingContext,
    restore: typeof Effect.interruptible,
  ) {
    const result = yield* invoke(row, run, context, restore);
    yield* finish(row, result);
    return result;
  });
  const revert = Effect.fn("EffectRunner.revert")(function* (
    applied: AppliedEffects,
    run: TemplateRun,
    context: BindingContext,
  ) {
    for (const row of Arr.reverse(applied)) {
      const { applicationId, ...data } = row;
      const startedAt = yield* now;
      const undo = yield* insert({
        ...data,
        applicationKey: EffectKey.make("revert:" + applicationId),
        reverts: applicationId,
        startedAt,
        failure: null,
      }).pipe(asRefusal);
      const result = yield* deliver(undo, run, context, Effect.uninterruptible).pipe(asRefusal);
      if (Result.isFailure(result))
        yield* Effect.logWarning("Could not revert effect", {
          applicationId,
          message: result.failure.message,
        });
    }
  }, Effect.uninterruptible);
  const contextFor = Effect.fn("EffectRunner.context")(function* (row: MomentRow | ApplicationRow) {
    const snapshot = yield* store.snapshot(row.runId).pipe(
      retryingStore(row.runId, "load an effect's run"),
      Effect.mapError((error) =>
        error._tag === "EnginePersistenceError"
          ? error
          : refused("Could not load the effect's run"),
      ),
    );
    const run = templateRun(snapshot, row.attemptId);
    const outcome = Option.fromNullOr(row.outcome);
    const context: BindingContext =
      "contextJson" in row && row.contextJson !== null
        ? {
            ...(yield* Schema.decodeUnknownEffect(RecordedContext)(row.contextJson).pipe(
              Effect.mapError(() => refused("Could not decode the saved effect context")),
            )),
            run: {
              id: row.runId,
              loop: row.loopName,
              attempt:
                row.moment === "start"
                  ? startEffectsOwner(snapshot.attempts, row.attemptId)
                  : row.attemptId,
            },
            moment: row.moment,
            outcome,
            workRepository: row.repository,
          }
        : yield* host.context(run, row.moment, outcome);
    return { run, context, snapshot };
  });
  const recordFailure = Effect.fn("EffectRunner.recordFailure")(function* (
    row: MomentRow | ApplicationRow,
    cause: Cause.Cause<unknown>,
  ) {
    const fields = { runId: row.runId, attemptId: row.attemptId, moment: row.moment };
    yield* Effect.annotateCurrentSpan(fields);
    const error = Cause.squash(cause);
    if ("applicationId" in row) {
      yield* Effect.logError("Could not process effect application", {
        ...fields,
        applicationId: row.applicationId,
        effect: row.effect,
        cause,
      });
      const reason = Schema.is(EffectRefusedError)(error)
        ? error.message
        : `Could not process the saved application of ${row.effect}`;
      return yield* end(row, Option.some(reason)).pipe(
        retryingStore(row.runId, "record a failed application"),
      );
    }
    yield* Effect.logError("Could not expand effect moment", {
      ...fields,
      momentId: row.momentId,
      cause,
    });
    const expansionFailure =
      Predicate.hasProperty(error, "message") &&
      Predicate.isString(error.message) &&
      error.message.length > 0
        ? error.message
        : "Could not expand the effect moment";
    const [updated] = yield* database
      .update(moments)
      .set({ expandedAt: yield* now, expansionFailure })
      .where(and(eq(moments.momentId, row.momentId), isNull(moments.expandedAt)))
      .returning({ id: moments.momentId })
      .execute()
      .pipe(storage, retryingStore(row.runId, "record a failed effect moment"));
    if (updated !== undefined)
      yield* bus.publish([
        {
          audience: { _tag: "Repository", repository: row.repository },
          target: { kind: "attention", id: `effect-moment:${row.momentId}` },
        },
      ]);
  });
  const isolate = <E>(work: Effect.Effect<void, E>, row: MomentRow | ApplicationRow) =>
    work.pipe(
      Effect.catchCauseIf(
        (cause) =>
          cause.reasons.every(
            (reason) =>
              Cause.isDieReason(reason) ||
              (Cause.isFailReason(reason) && Schema.is(EffectRefusedError)(reason.error)),
          ),
        (cause) => recordFailure(row, cause),
      ),
    );
  const expand = Effect.fn("EffectRunner.expand")(
    function* (row: MomentRow) {
      const { run, context } = yield* contextFor(row);
      const entries = yield* host.declared(run, context, true);
      const pending = yield* Effect.forEach(
        Option.getOrElse(entries, () => []),
        (entry) =>
          values(row.attemptId, entry, context, row.moment === "ci_green" ? "ci" : "driver", true),
      );
      const expandedAt = yield* now;
      const refusals = yield* database
        .transaction((tx) =>
          Effect.gen(function* () {
            const failed: Array<ApplicationRow> = [];
            for (const data of pending) {
              const [existing] = yield* tx
                .select({ id: table.applicationId })
                .from(table)
                .where(eq(table.applicationKey, data.applicationKey))
                .limit(1)
                .execute();
              if (existing !== undefined) continue;
              const [inserted] = yield* tx.insert(table).values(data).returning().execute();
              if (inserted?.state === "unbound") failed.push(inserted);
            }
            yield* tx
              .update(moments)
              .set({ expandedAt })
              .where(eq(moments.momentId, row.momentId))
              .execute();
            return failed;
          }),
        )
        .pipe(storage, retryingStore(row.runId, "save the effects of a moment"));
      for (const failure of refusals)
        yield* publish(failure, "unbound", Option.fromNullOr(failure.failure));
      yield* Effect.logInfo("Expanded effect moment", {
        runId: run.id,
        moment: row.moment,
        count: pending.length,
      });
    },
    isolate,
    storage,
  );
  // Once the handler has answered, retry only the result write, even for a non-idempotent delivery.
  const unsavedResults = new Map<ItemKey, Effect.Effect<void, EnginePersistenceError>>();
  const process = Effect.fn("EffectRunner.process")(
    function* (row: ApplicationRow) {
      if (row.state === "applying" && !row.idempotent)
        return yield* end(row, Option.some(interrupted));
      const { run, context, snapshot } = yield* contextFor(row);
      // Outcome picks and CI writes resume through the operator or the next poll.
      if (!row.deferred && !canResumeStart(row, snapshot)) {
        yield* Effect.logInfo("Skipped interrupted inline effect", {
          runId: row.runId,
          attemptId: row.attemptId,
          moment: row.moment,
          state: snapshot.run.state._tag,
        });
        return yield* end(row, Option.some(interrupted));
      }
      const startedAt = yield* now;
      const [claimed] = yield* database
        .update(table)
        .set({ state: "applying", startedAt })
        .where(and(eq(table.applicationId, row.applicationId), eq(table.state, row.state)))
        .returning()
        .execute();
      if (claimed === undefined)
        return yield* Effect.logInfo("Skipped an effect application whose state changed", {
          runId: row.runId,
          applicationId: row.applicationId,
        });
      const result = yield* invoke(claimed, run, context, Effect.interruptible);
      const save = finish(claimed, result);
      yield* save.pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            unsavedResults.set(run.itemKey, save);
          }),
        ),
      );
    },
    isolate,
    storage,
    Effect.uninterruptible,
  );
  const itemsByRun = database
    .select({ runId: runs.runId, repository: runs.repository, itemKey: triggerEvents.itemKey })
    .from(runs)
    .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
    .as("items_by_run");
  // Capture interrupted writes before the driver starts. The worker can run after a new
  // attempt has already started writing.
  const interruptedAtStartup = yield* database
    .select({ itemKey: itemsByRun.itemKey, application: table })
    .from(table)
    .innerJoin(itemsByRun, eq(itemsByRun.runId, table.runId))
    .where(and(eq(table.state, "applying"), ne(table.moment, "tool")))
    .orderBy(asc(table.applicationId))
    .execute()
    .pipe(
      Effect.catch((error) =>
        Effect.logError("Could not read interrupted effect applications", { error }).pipe(
          Effect.as([]),
        ),
      ),
      Effect.map((rows) => {
        const byItem = new Map<ItemKey, Array<ApplicationRow>>();
        for (const { itemKey, application } of rows) {
          const group = byItem.get(itemKey);
          if (group === undefined) byItem.set(itemKey, [application]);
          else group.push(application);
        }
        return byItem;
      }),
    );
  const locks = yield* RcMap.make({ lookup: (_itemKey: ItemKey) => Semaphore.make(1) });
  const unexpanded = isNull(moments.expandedAt);
  const queued = and(eq(table.deferred, true), eq(table.state, "pending"));
  const drainItem = Effect.fn("EffectRunner.drainItem")(
    function* (itemKey: ItemKey, starting: Option.Option<AttemptId>) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const lock = yield* RcMap.get(locks, itemKey);
      yield* lock.takeScoped(1);
      const save = unsavedResults.get(itemKey);
      if (save !== undefined) {
        yield* Effect.logInfo("Retrying an effect result write", { itemKey });
        yield* save;
        unsavedResults.delete(itemKey);
      }
      const recovery = interruptedAtStartup.get(itemKey) ?? [];
      for (const row of recovery) {
        const newest = yield* latest(row.applicationKey);
        if (
          Option.exists(
            newest,
            (entry) => entry.applicationId === row.applicationId && entry.state === "applying",
          )
        )
          yield* process(row);
      }
      interruptedAtStartup.delete(itemKey);
      const onItem = eq(itemsByRun.itemKey, itemKey);
      const due = yield* database
        .select({ ...getColumns(moments), repository: itemsByRun.repository })
        .from(moments)
        .innerJoin(itemsByRun, eq(itemsByRun.runId, moments.runId))
        .where(and(onItem, unexpanded))
        .orderBy(asc(moments.momentId))
        .execute();
      for (const row of due) {
        if (Option.contains(starting, row.attemptId)) continue;
        yield* expand(row);
      }
      const pending = yield* database
        .select(getColumns(table))
        .from(table)
        .innerJoin(itemsByRun, eq(itemsByRun.runId, table.runId))
        .where(and(onItem, queued))
        .orderBy(asc(table.applicationId))
        .execute();
      for (const row of pending) {
        if (Option.contains(starting, row.attemptId)) continue;
        yield* process(row);
      }
    },
    Effect.scoped,
    storage,
  );
  const scope = yield* Effect.scope;
  const awaitDrain = Effect.fn("EffectRunner.awaitDrain")(function* (
    itemKey: ItemKey,
    starting: Option.Option<AttemptId>,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    // Canceling the attempt interrupts its wait, but the worker still owns the item permit.
    const worker = yield* Effect.forkIn(drainItem(itemKey, starting), scope);
    yield* Fiber.join(worker);
  });
  const workers = yield* FiberMap.make<ItemKey>();
  const slots = yield* Semaphore.make(8);
  const schedule = Effect.fn("EffectRunner.schedule")(function* () {
    const due = yield* database
      .select({ itemKey: itemsByRun.itemKey })
      .from(moments)
      .innerJoin(itemsByRun, eq(itemsByRun.runId, moments.runId))
      .where(unexpanded)
      .orderBy(asc(moments.momentId))
      .limit(100)
      .execute();
    const pending = yield* database
      .select({ itemKey: itemsByRun.itemKey })
      .from(table)
      .innerJoin(itemsByRun, eq(itemsByRun.runId, table.runId))
      .where(queued)
      .execute();
    const items = new Set([...interruptedAtStartup.keys(), ...unsavedResults.keys()]);
    for (const row of [...due, ...pending]) items.add(row.itemKey);
    for (const itemKey of items)
      yield* FiberMap.run(
        workers,
        itemKey,
        slots.withPermit(drainItem(itemKey, Option.none())).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("Could not process item effects", { itemKey, cause }),
          ),
        ),
        { onlyIfMissing: true },
      );
  }, storage);
  const apply = Effect.fn("EffectRunner.apply")(function* (
    effects: ReadonlyArray<PreparedEffect>,
    run: TemplateRun,
    context: BindingContext,
    origin: EffectOrigin,
    applied: AppliedEffects = [],
  ) {
    yield* Effect.annotateCurrentSpan({ runId: run.id, itemKey: run.itemKey });
    const starting = context.moment === "start" ? Option.some(context.run.attempt) : Option.none();
    const items = new Set<ItemKey>();
    for (const { bound } of effects)
      items.add(
        Option.match(bound.target, { onNone: () => run.itemKey, onSome: (target) => target.key }),
      );
    if (origin === "operator" && context.moment === "outcome") items.add(run.itemKey);
    // A CI wait can change both an issue and a pull request. Acquire their permits in a fixed order.
    for (const itemKey of [...items].sort()) {
      yield* awaitDrain(itemKey, starting).pipe(asRefusal);
      const lock = yield* RcMap.get(locks, itemKey);
      yield* lock.takeScoped(1);
    }
    const refusals =
      context.moment === "outcome" ? effects.filter(({ refusal }) => Option.isSome(refusal)) : [];
    if (refusals.length > 0)
      yield* Effect.logInfo(
        "Skipped the outcome's inline effects because usine can't prepare all",
        {
          runId: run.id,
          attemptId: run.attempt,
          outcome: context.outcome,
          refused: refusals.map(({ bound }) => bound.effect),
          skipped: effects.length - refusals.length,
        },
      );
    for (const entry of refusals.length > 0 ? refusals : effects) {
      let data = yield* values(run.attempt, entry, context, origin, false);
      const previous = yield* latest(data.applicationKey).pipe(asRefusal);
      if (Option.isSome(previous)) {
        const prior = previous.value;
        if (prior.state === "applied") {
          if (refusals.length === 0) {
            yield* Effect.logInfo("Skipped an applied effect", { key: data.applicationKey });
            continue;
          }
          // An effect that binds its arguments unchanged has the same key when it's refused. A
          // separate key records the refusal, and a later pick still skips the applied change.
          data = { ...data, applicationKey: EffectKey.make(`unbound:${data.applicationKey}`) };
        }
        if (prior.state === "applying" && !prior.idempotent) {
          yield* end(prior, Option.some(interrupted)).pipe(asRefusal);
          return yield* refused(interrupted);
        }
        // A restart applies the effects of a result again. Only the operator can check whether an
        // interrupted one applied, and pick the outcome again. A cut start applies again.
        if (
          origin === "driver" &&
          context.moment !== "start" &&
          prior.failure === interrupted &&
          !prior.idempotent
        ) {
          yield* Effect.logWarning("Left an interrupted effect to the operator", {
            key: data.applicationKey,
            runId: run.id,
            effect: prior.effect,
            moment: context.moment,
          });
          return yield* refused(interrupted);
        }
      }
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const row = yield* insert(data).pipe(asRefusal);
          if (Option.isSome(entry.refusal)) {
            yield* publish(row, "unbound", entry.refusal);
            return yield* refused(entry.refusal.value);
          }
          applied.push(row);
          const result = yield* deliver(row, run, context, restore).pipe(asRefusal);
          if (Result.isFailure(result)) return yield* result.failure;
        }),
      );
    }
    return applied;
  }, Effect.scoped);
  const retry = Effect.fn("EffectRunner.retry")(function* (runId: RunId, applicationId: number) {
    yield* Effect.annotateCurrentSpan({ runId, applicationId });
    const [selected] = yield* database
      .select()
      .from(table)
      .where(and(eq(table.applicationId, applicationId), eq(table.runId, runId)))
      .execute()
      .pipe(storage);
    if (selected === undefined)
      return yield* EffectNotRetryable.make({ applicationId, state: "missing" });

    const { run, context } = yield* contextFor(selected);
    const startedAt = yield* now;
    const row = yield* database
      .transaction((tx) =>
        Effect.gen(function* () {
          const [current] = yield* tx
            .select()
            .from(table)
            .where(eq(table.applicationKey, selected.applicationKey))
            .orderBy(desc(table.applicationId))
            .limit(1)
            .execute();
          if (
            current === undefined ||
            current.state !== "failed" ||
            !current.deferred ||
            current.origin === "agent" ||
            selected.origin === "agent"
          )
            return yield* EffectNotRetryable.make({
              applicationId,
              state: current?.state ?? "missing",
            });
          const { applicationId: _id, ...data } = current;
          const [next] = yield* tx
            .insert(table)
            .values({
              ...data,
              origin: "operator",
              startedAt,
              endedAt: null,
              state: "applying",
              failure: null,
            })
            .returning()
            .execute();
          if (next === undefined)
            return yield* EffectNotRetryable.make({ applicationId, state: current.state });
          return next;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          Schema.is(EffectNotRetryable)(error)
            ? error
            : EnginePersistenceError.make({ operation: "retry effect", cause: error }),
        ),
      );
    const result = yield* deliver(row, run, context, Effect.interruptible);
    if (Result.isFailure(result)) return yield* result.failure;
  }, Effect.uninterruptible);
  const green = Effect.fn("EffectRunner.green")(function* (
    snapshot: RunSnapshot,
    bound: ReadonlyArray<BoundEffect>,
    origin: "ci" | "operator",
    pullRequest: PullRequestNumber,
  ) {
    const attempt = snapshot.attempts.at(-1);
    if (attempt === undefined) return yield* refused("The CI wait has no attempt");
    const run = { ...templateRun(snapshot, attempt.id), pullRequest: Option.some(pullRequest) };
    const context = yield* host.context(run, "ci_green", Option.none());
    yield* apply(
      bound.map((value) => ({
        bound: value,
        idempotent: host.idempotent(value.effect),
        refusal: Option.none(),
      })),
      run,
      context,
      origin,
    );
  });
  return { apply, revert, schedule: schedule(), retry, green };
});

export class EffectRunner extends Context.Service<
  EffectRunner,
  {
    /**
     * Applies `effects` in order and stops at the first refusal. If an effect of an outcome is
     * already refused in its preparation, applies none of them and fails with that refusal, even
     * if an earlier call applied the effect.
     */
    readonly apply: (
      effects: ReadonlyArray<PreparedEffect>,
      run: TemplateRun,
      context: BindingContext,
      origin: EffectOrigin,
      applied?: AppliedEffects,
    ) => Effect.Effect<AppliedEffects, EffectRefusedError>;
    readonly revert: (
      applied: AppliedEffects,
      run: TemplateRun,
      context: BindingContext,
    ) => Effect.Effect<void, EffectRefusedError>;
    readonly green: (
      snapshot: RunSnapshot,
      effects: ReadonlyArray<BoundEffect>,
      origin: "ci" | "operator",
      pr: PullRequestNumber,
    ) => Effect.Effect<void, EffectRefusedError>;
    readonly schedule: Effect.Effect<void, EnginePersistenceError>;
    readonly retry: (
      run: RunId,
      id: number,
    ) => Effect.Effect<void, EffectNotRetryable | EffectRefusedError | EnginePersistenceError>;
  }
>()("@usine/engine/effects/runner/EffectRunner") {
  static readonly layer = Layer.effect(EffectRunner, durableWorker("effect-runner", makeRunner));
}
