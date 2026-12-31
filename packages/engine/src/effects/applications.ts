import { alias } from "drizzle-orm/sqlite-core";
import { AttemptId } from "@usine/core/attempt";
import {
  EffectFailureState,
  EffectKey,
  EffectName,
  EffectOrigin,
  EffectMoment,
  GITHUB_LABELS,
} from "@usine/core/effect";
import { ItemKey, ItemRef } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import { RepositoryName } from "@usine/core/repository";
import { LoopName, OutcomeName, LoopLabelChange } from "@usine/core/loop";
import { and, asc, eq, gt, gte, inArray, isNotNull, ne, notExists } from "drizzle-orm";
import { Array as Arr, Context, DateTime, Effect, Equal, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { effectApplications as table, effectMoments, runs } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { LoopLabelRecord } from "./model.ts";

const FailedExpansion = Schema.Struct({
  momentId: Schema.Int,
  runId: RunId,
  attemptId: AttemptId,
  loop: LoopName,
  repository: RepositoryName,
  moment: EffectMoment,
  message: Schema.NonEmptyString,
});

const fields = {
  applicationId: Schema.Int,
  applicationKey: EffectKey,
  runId: RunId,
  attemptId: AttemptId,
  loopName: LoopName,
  repository: RepositoryName,
  moment: EffectMoment,
  outcome: Schema.OptionFromNullOr(OutcomeName),
  effect: EffectName,
  origin: EffectOrigin,
  targetKey: Schema.OptionFromNullOr(ItemKey),
  targetJson: Schema.OptionFromNullOr(ItemRef),
  argsJson: Schema.Json,
  reverts: Schema.OptionFromNullOr(Schema.Int),
  deferred: Schema.Boolean,
  startedAt: Schema.DateTimeUtcFromString,
};
const Failed = Schema.Struct({
  ...fields,
  state: EffectFailureState,
  failure: Schema.NonEmptyString,
  endedAt: Schema.DateTimeUtcFromString,
});
export type FailedApplication = typeof Failed.Type;
const Application = Schema.Union([
  Failed,
  Schema.Struct({
    ...fields,
    state: Schema.Literals(["pending", "applying"]),
    failure: Schema.Null,
    endedAt: Schema.Null,
  }),
  Schema.Struct({
    ...fields,
    state: Schema.Literal("applied"),
    failure: Schema.Null,
    endedAt: Schema.DateTimeUtcFromString,
  }),
  Schema.Struct({
    ...fields,
    state: Schema.Literal("reverted"),
    failure: Schema.OptionFromNullOr(Schema.NonEmptyString),
    endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
]);
export type Application = typeof Application.Type;
const decodeApplications = Schema.decodeUnknownEffect(Schema.Array(Application));
const latestApplications = (rows: ReadonlyArray<Application>) => [
  ...new Map(rows.map((row) => [row.applicationKey, row])).values(),
];
// Each try of an outcome prepares all its inline effects before it applies one. A newer inline row
// of the outcome shows that a later try got past this refusal or stopped at another one. The refused
// effect itself can lack a newer row, because a try skips an effect that was already applied.
const isRetriedRefusal = (row: Application, rows: ReadonlyArray<Application>) =>
  row.state === "unbound" &&
  row.moment === "outcome" &&
  rows.some(
    (other) =>
      other.applicationId > row.applicationId &&
      other.attemptId === row.attemptId &&
      Equal.equals(other.outcome, row.outcome),
  );
const labelRecord = Effect.fn("EffectApplications.labelRecord")(function* (row: Application) {
  if (row.moment === "tool" || Option.isNone(row.targetKey) || row.effect !== GITHUB_LABELS)
    return Option.none<LoopLabelRecord>();
  const { add, remove } = yield* Schema.decodeUnknownEffect(LoopLabelChange)(row.argsJson);
  return Option.some(
    LoopLabelRecord.make({
      runId: row.runId,
      attemptId: row.attemptId,
      loop: row.loopName,
      repository: row.repository,
      itemKey: row.targetKey.value,
      moment: row.moment,
      at: row.startedAt,
      added: Option.isNone(row.reverts) ? add : remove,
      removed: Option.isNone(row.reverts) ? remove : add,
      state: row.state,
      failure: row.state === "reverted" ? row.failure : Option.fromNullOr(row.failure),
    }),
  );
});
const persist = Effect.mapError((cause: unknown) =>
  EnginePersistenceError.make({ operation: "read or write effect applications", cause }),
);
const make = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const history = Effect.fn("EffectApplications.history")(function* (
    ids: ReadonlyArray<AttemptId>,
  ) {
    if (ids.length === 0) return [];
    return yield* database
      .select()
      .from(table)
      .where(inArray(table.attemptId, [...ids]))
      .orderBy(asc(table.applicationId))
      .execute()
      .pipe(Effect.flatMap(decodeApplications));
  }, persist);
  const labels = (rows: ReadonlyArray<Application>) =>
    Effect.forEach(rows, labelRecord).pipe(Effect.map(Arr.getSomes));
  const newer = alias(table, "newer_application");
  return {
    history,
    expansionFailures: database
      .select({
        momentId: effectMoments.momentId,
        runId: effectMoments.runId,
        attemptId: effectMoments.attemptId,
        loop: runs.loopName,
        repository: runs.repository,
        moment: effectMoments.moment,
        message: effectMoments.expansionFailure,
      })
      .from(effectMoments)
      .innerJoin(runs, eq(runs.runId, effectMoments.runId))
      .where(isNotNull(effectMoments.expansionFailure))
      .orderBy(asc(effectMoments.momentId))
      .execute()
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(FailedExpansion))),
        persist,
        Effect.withSpan("EffectApplications.expansionFailures"),
      ),
    // Failed deliveries can outlive the overview's window of recent closed runs.
    failures: database
      .select()
      .from(table)
      .where(
        and(
          inArray(table.state, EffectFailureState.literals),
          eq(table.deferred, true),
          notExists(
            database
              .select({ id: newer.applicationId })
              .from(newer)
              .where(
                and(
                  eq(newer.applicationKey, table.applicationKey),
                  gt(newer.applicationId, table.applicationId),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(table.applicationId))
      .execute()
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Failed))),
        persist,
        Effect.withSpan("EffectApplications.failures"),
      ),
    onItem: Effect.fn("EffectApplications.onItem")(function* (
      itemKey: ItemKey,
      since: DateTime.Utc,
    ) {
      const rows = yield* database
        .select()
        .from(table)
        .where(
          and(
            eq(table.targetKey, itemKey),
            eq(table.effect, GITHUB_LABELS),
            ne(table.state, "pending"),
            gte(table.startedAt, encodeDateTime(since)),
          ),
        )
        .orderBy(asc(table.startedAt), asc(table.applicationId))
        .execute();
      const applications = yield* decodeApplications(rows);
      return yield* labels(applications);
    }, persist),
    failed: Effect.fn("EffectApplications.failed")(function* (ids: ReadonlyArray<AttemptId>) {
      const rows = yield* history(ids);
      return latestApplications(rows)
        .filter(
          (row): row is FailedApplication => row.state === "failed" || row.state === "unbound",
        )
        .filter((row) => !row.deferred && !isRetriedRefusal(row, rows))
        .sort((a, b) => DateTime.Order(a.startedAt, b.startedAt));
    }),
  };
});

export class EffectApplications extends Context.Service<
  EffectApplications,
  {
    readonly expansionFailures: Effect.Effect<
      ReadonlyArray<typeof FailedExpansion.Type>,
      EnginePersistenceError
    >;
    readonly failures: Effect.Effect<ReadonlyArray<FailedApplication>, EnginePersistenceError>;
    readonly history: (
      attempts: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<ReadonlyArray<Application>, EnginePersistenceError>;
    readonly onItem: (
      item: ItemKey,
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<LoopLabelRecord>, EnginePersistenceError>;
    readonly failed: (
      ids: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<ReadonlyArray<FailedApplication>, EnginePersistenceError>;
  }
>()("@usine/engine/effects/applications/EffectApplications") {
  static readonly layer = Layer.effect(EffectApplications, make);
}
