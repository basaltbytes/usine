import { jsonKey } from "@usine/core/json-key";
import type { AttemptId } from "@usine/core/attempt";
import type { ItemNumber } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import type { StepOutput } from "@usine/core/step/output";
import { DateTime, Effect, Layer, Option, Order, Ref } from "effect";
import type { EnginePersistenceError } from "../engine/error.ts";
import { compress, encodeContent } from "./gzip.ts";
import { StepOutputPrunedError, StepOutputStore, StoredStepOutput } from "./store.ts";

// SQLite's binary collation compares UTF-8 bytes, independent of the host locale.
const binaryOrder = Order.mapInput(Order.Array(Order.Number), (value: string) =>
  Array.from(new TextEncoder().encode(value)),
);

/** A stored output; `output` is `None` once retention deleted its body. */
interface Entry {
  readonly ref: StoredStepOutput;
  readonly output: Option.Option<StepOutput>;
}

/**
 * Provides an independent store. `succeeded` reads the caller's attempt outcomes, and `closedAt`
 * reads the time an Item closed or merged, `None` while it is open or unknown; it defaults to no
 * closed Items.
 */
export const memoryStepOutputLayer = (
  succeeded: (attemptId: AttemptId) => Effect.Effect<boolean, EnginePersistenceError>,
  closedAt: (
    repository: RepositoryName,
    itemNumber: ItemNumber,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EnginePersistenceError> = () =>
    Effect.succeedNone,
) =>
  Layer.effect(
    StepOutputStore,
    Effect.gen(function* () {
      const state = yield* Ref.make<ReadonlyMap<string, Entry>>(new Map());
      // Fails for a pruned body, and returns `None` for a missing output or one hidden by its attempt.
      const readEntry = Effect.fnUntraced(function* (attemptId: AttemptId, name: string) {
        if (!(yield* succeeded(attemptId))) return Option.none();
        const stored = (yield* Ref.get(state)).get(jsonKey([attemptId, name]));
        if (stored === undefined) return Option.none();
        if (Option.isSome(stored.ref.prunedAt))
          return yield* StepOutputPrunedError.make({
            attemptId,
            output: stored.ref.name,
            prunedAt: stored.ref.prunedAt.value,
          });
        return Option.map(stored.output, (output) => ({ ref: stored.ref, output }));
      });
      return StepOutputStore.of({
        write: Effect.fn("StepOutputStore.write")(function* (context, outputs) {
          yield* Effect.annotateCurrentSpan({ attemptId: context.attemptId, runId: context.runId });
          const createdAt = yield* DateTime.now;
          yield* Ref.update(state, (current) => {
            const next = new Map(current);
            for (const output of outputs) {
              const key = jsonKey([context.attemptId, output.name]);
              const previous = next.get(key);
              next.set(key, {
                ref: StoredStepOutput.make({
                  ...output.ref,
                  ...context,
                  createdAt: previous?.ref.createdAt ?? createdAt,
                }),
                output: Option.some(output),
              });
            }
            return next;
          });
          yield* Effect.logInfo("Stored step outputs", {
            attemptId: context.attemptId,
            outputs: outputs.length,
          });
        }),
        list: Effect.fn("StepOutputStore.list")(function* (repository, itemNumber, type) {
          yield* Effect.annotateCurrentSpan({ repository, itemNumber });
          const current = yield* Ref.get(state);
          const matching = [...current.values()].filter(
            ({ ref }) =>
              ref.repository.toLowerCase() === repository.toLowerCase() &&
              Option.contains(ref.itemNumber, itemNumber) &&
              (Option.isNone(type) || ref.type === type.value),
          );
          const visible = yield* Effect.filter(matching, ({ ref }) => succeeded(ref.attemptId));
          return visible
            .map(({ ref }) => ref)
            .sort((a, b) => binaryOrder(a.attemptId, b.attemptId) || binaryOrder(a.name, b.name));
        }),
        read: Effect.fn("StepOutputStore.read")(function* (attemptId, name) {
          yield* Effect.annotateCurrentSpan({ attemptId, name });
          const stored = yield* readEntry(attemptId, name);
          return Option.map(stored, ({ output }) => output);
        }),
        readCompressed: Effect.fn("StepOutputStore.readCompressed")(function* (attemptId, name) {
          yield* Effect.annotateCurrentSpan({ attemptId, name });
          const stored = yield* readEntry(attemptId, name);
          if (Option.isNone(stored)) return Option.none();
          const { ref, output } = stored.value;
          const gzip = yield* encodeContent(output.content).pipe(Effect.flatMap(compress));
          return Option.some({ output: ref, gzip });
        }),
        prune: Effect.fn("StepOutputStore.prune")(function* (closedBefore) {
          yield* Effect.annotateCurrentSpan({ closedBefore: DateTime.formatIso(closedBefore) });
          const prunedAt = yield* DateTime.now;
          const current = yield* Ref.get(state);
          const expired = yield* Effect.filter([...current.entries()], ([, { ref }]) =>
            Option.isNone(ref.prunedAt) && Option.isSome(ref.itemNumber)
              ? closedAt(ref.repository, ref.itemNumber.value).pipe(
                  Effect.map(Option.exists((closed) => DateTime.isLessThan(closed, closedBefore))),
                )
              : Effect.succeed(false),
          );
          yield* Ref.update(state, (latest) => {
            const next = new Map(latest);
            for (const [key, { ref }] of expired)
              next.set(key, {
                ref: StoredStepOutput.make({ ...ref, prunedAt: Option.some(prunedAt) }),
                output: Option.none(),
              });
            return next;
          });
          yield* (expired.length > 0 ? Effect.logInfo : Effect.logDebug)(
            "Pruned step output bodies of closed items",
            {
              closedBefore: DateTime.formatIso(closedBefore),
              pruned: expired.length,
            },
          );
          return expired.length;
        }),
      });
    }),
  );
