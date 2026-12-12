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
import { ItemRef, PullRequestNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { RunId } from "@usine/core/run";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  Array as Arr,
  type Brand,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { RunDatabase } from "../database/database.ts";
import { effectApplications as table, effectMoments as moments } from "../database/schema.ts";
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
});
const interrupted = "usine stopped while applying this effect; it may have applied";
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const refused = (message: string) => EffectRefusedError.make({ message });
const storage = Effect.mapError((cause: unknown) =>
  EnginePersistenceError.make({ operation: "record an effect application", cause }),
);
const asRefusal = Effect.mapError((error: EnginePersistenceError) =>
  refused(`Could not ${error.operation}`),
);

type ApplicationRow = typeof table.$inferSelect;
export type AppliedEffects = Array<ApplicationRow>;
const makeRunner = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const host = yield* LoopEffects;
  const store = yield* RunStore;
  const outputs = yield* StepOutputStore;
  const digests = yield* Digest.Digest;
  const values = Effect.fn("EffectRunner.prepare")(function* (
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
      run: { id: runId, attempt: attemptId, loop: loopName },
      moment,
      workRepository: repository,
    } = context;
    const outcome = Option.getOrNull(context.outcome);
    const digest = yield* digests.digest(
      Digest.sha256,
      new TextEncoder().encode(jsonKey([runId, attemptId, moment, outcome, effect, args])),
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
  }, storage);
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
    yield* database.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(table)
          .set({ state, failure: Option.getOrNull(failure), endedAt })
          .where(eq(table.applicationId, row.applicationId))
          .execute();
        if (row.reverts !== null && state === "applied")
          yield* tx
            .update(table)
            .set({ state: "reverted" })
            .where(eq(table.applicationId, row.reverts))
            .execute();
      }),
    );
    yield* publish(row, state, failure);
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
  const deliver = Effect.fn("EffectRunner.deliver")(function* (
    row: ApplicationRow,
    run: TemplateRun,
    context: BindingContext,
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
    const result = yield* (
      row.failure === null
        ? host.apply(bound, request, row.reverts !== null)
        : Effect.fail(refused(row.failure))
    ).pipe(Effect.result);
    yield* end(
      row,
      Option.map(Result.getFailure(result), (error) => error.message),
    ).pipe(retryingStore(row.runId, "record the result of an effect"));
    return result;
  });
  const apply = Effect.fn("EffectRunner.apply")(function* (
    effects: ReadonlyArray<PreparedEffect>,
    run: TemplateRun,
    context: BindingContext,
    origin: EffectOrigin,
    applied: AppliedEffects = [],
  ) {
    for (const entry of effects) {
      const data = yield* values(entry, context, origin, false).pipe(asRefusal);
      const previous = yield* latest(data.applicationKey).pipe(asRefusal);
      if (Option.isSome(previous)) {
        const prior = previous.value;
        if (prior.state === "applied") {
          yield* Effect.logInfo("Skipped an applied effect", { key: data.applicationKey });
          continue;
        }
        if (prior.state === "applying" && !prior.idempotent) {
          yield* end(prior, Option.some(interrupted)).pipe(asRefusal);
          return yield* refused(interrupted);
        }
      }
      const row = yield* insert(data).pipe(asRefusal);
      if (Option.isSome(entry.refusal)) {
        yield* publish(row, "unbound", entry.refusal);
        return yield* refused(entry.refusal.value);
      }
      applied.push(row);
      const result = yield* deliver(row, run, context).pipe(asRefusal);
      if (Result.isFailure(result)) return yield* result.failure;
    }
    return applied;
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
      const result = yield* deliver(undo, run, context).pipe(asRefusal);
      if (Result.isFailure(result))
        yield* Effect.logWarning("Could not revert effect", {
          applicationId,
          message: result.failure.message,
        });
    }
  });
  const contextFor = Effect.fn("EffectRunner.context")(function* (
    row: typeof moments.$inferSelect | ApplicationRow,
  ) {
    const snapshot = yield* store.snapshot(row.runId);
    const run = templateRun(snapshot, row.attemptId);
    const outcome = Option.fromNullOr(row.outcome);
    const context: BindingContext =
      "contextJson" in row && row.contextJson !== null
        ? {
            ...(yield* Schema.decodeUnknownEffect(RecordedContext)(row.contextJson)),
            run: { id: row.runId, loop: row.loopName, attempt: row.attemptId },
            moment: row.moment,
            outcome,
            workRepository: row.repository,
          }
        : yield* host.context(run, row.moment, outcome);
    return { run, context };
  }, storage);
  const expand = Effect.fn("EffectRunner.expand")(function* (row: typeof moments.$inferSelect) {
    const { run, context } = yield* contextFor(row);
    const entries = yield* host.declared(run, context, true);
    const pending = yield* Effect.forEach(
      Option.getOrElse(entries, () => []),
      (entry) => values(entry, context, row.moment === "ci_green" ? "ci" : "driver", true),
    );
    const expandedAt = yield* now;
    const refusals = yield* database.transaction((tx) =>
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
    );
    for (const failure of refusals)
      yield* publish(failure, "unbound", Option.fromNullOr(failure.failure));
    yield* Effect.logInfo("Expanded effect moment", {
      runId: run.id,
      moment: row.moment,
      count: pending.length,
    });
  }, storage);
  const process = Effect.fn("EffectRunner.process")(function* (row: ApplicationRow) {
    if (row.state === "applying" && !row.idempotent)
      return yield* end(row, Option.some(interrupted));
    const { run, context } = yield* contextFor(row);
    const startedAt = yield* now;
    const [claimed] = yield* database
      .update(table)
      .set({ state: "applying", startedAt })
      .where(and(eq(table.applicationId, row.applicationId), eq(table.state, row.state)))
      .returning()
      .execute();
    if (claimed !== undefined) yield* deliver(claimed, run, context);
  }, storage);
  // Capture interrupted writes before the driver starts. The worker can run after a new
  // attempt has already started writing.
  const interruptedAtStartup = yield* database
    .select()
    .from(table)
    .where(eq(table.state, "applying"))
    .orderBy(asc(table.applicationId))
    .execute()
    .pipe(
      Effect.catch((error) =>
        Effect.logError("Could not read interrupted effect applications", { error }).pipe(
          Effect.as([]),
        ),
      ),
      Effect.flatMap(Ref.make),
    );
  const drain = Effect.fn("EffectRunner.drain")(function* (recover: boolean) {
    if (recover) {
      const interruptedRows = yield* Ref.getAndSet(interruptedAtStartup, []);
      for (const row of interruptedRows) {
        const newest = yield* latest(row.applicationKey);
        if (Option.exists(newest, (entry) => entry.applicationId === row.applicationId))
          yield* process(row).pipe(
            Effect.catch((error) =>
              Effect.logError("Could not recover application", {
                applicationId: row.applicationId,
                error,
              }),
            ),
          );
      }
    }
    const due = yield* database
      .select()
      .from(moments)
      .where(isNull(moments.expandedAt))
      .orderBy(asc(moments.momentId))
      .limit(100)
      .execute();
    for (const row of due)
      yield* expand(row).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not expand moment", { momentId: row.momentId, error }),
        ),
      );
    const pending = yield* database
      .select()
      .from(table)
      .where(and(eq(table.deferred, true), eq(table.state, "pending")))
      .orderBy(asc(table.applicationId))
      .execute();
    for (const row of pending)
      yield* process(row).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not process effect", { applicationId: row.applicationId, error }),
        ),
      );
  }, storage);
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
    const { run, context } = yield* contextFor(row);
    yield* deliver(row, run, context);
  });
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
  return { apply, revert, drain, retry, green };
});

export class EffectRunner extends Context.Service<
  EffectRunner,
  {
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
    readonly drain: (recover: boolean) => Effect.Effect<void, EnginePersistenceError>;
    readonly retry: (
      run: RunId,
      id: number,
    ) => Effect.Effect<void, EffectNotRetryable | EnginePersistenceError>;
  }
>()("@usine/engine/effects/runner/EffectRunner") {
  static readonly layer = Layer.effect(EffectRunner, makeRunner);
}
