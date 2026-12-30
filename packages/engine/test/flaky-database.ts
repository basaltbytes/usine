import { NodeCrypto, NodeServices } from "@effect/platform-node";
import type { InstanceDirectory } from "@usine/core/instance";
import { Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import { RunDatabase, type RunDatabaseClient } from "../src/database/database.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { LoopEffects } from "../src/effects/effects.ts";
import { layerWithDatabase } from "../src/engine/engine.ts";
import { EnginePersistenceError } from "../src/engine/error.ts";
import type { StepExecutor } from "../src/step-executor.ts";
import { StepOutputStore } from "../src/step-outputs/store.ts";
import { conditionLayer, stillMatches, undeclaredPools } from "./support.ts";

/** The number of upcoming transactions that fail before they start. */
export interface Failures {
  left: number;
}

/** Returns `effect`, or a lock failure of `operation` while `failures.left` is positive. */
const failingWhile = <A, E, R>(
  failures: Failures,
  operation: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | EnginePersistenceError, R> =>
  Effect.suspend((): Effect.Effect<A, E | EnginePersistenceError, R> => {
    if (failures.left <= 0) return effect;
    failures.left -= 1;
    return Effect.fail(
      EnginePersistenceError.make({ operation, cause: new Error("database is locked") }),
    );
  });

/**
 * Returns the instance's database, with transactions and step output writes that fail while
 * `failures.left` is positive.
 */
const flakyDatabase = (directory: InstanceDirectory, failures: Failures) =>
  Layer.mergeAll(
    Layer.effect(
      RunDatabase,
      Effect.gen(function* () {
        const database = yield* RunDatabase;
        const transaction = <A, E, R>(
          work: (tx: RunDatabaseClient) => Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E | SqlError.SqlError | EnginePersistenceError, R> =>
          failingWhile(failures, "transaction", database.transaction(work));
        return new Proxy(database, {
          get: (target, property) => {
            if (property === "transaction") return transaction;
            // SAFETY: the proxy only forwards members of the database client.
            const member = target[property as keyof RunDatabaseClient];
            return member instanceof Function ? member.bind(target) : member;
          },
        });
      }),
    ),
    Layer.effect(
      StepOutputStore,
      Effect.map(StepOutputStore, (outputs) =>
        StepOutputStore.of({
          ...outputs,
          write: (context, written) =>
            failingWhile(failures, "write step outputs", outputs.write(context, written)),
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(localSqliteLayer(directory)));

/** Returns the engine on `flakyDatabase` with `executor`; every queued Event's trigger still matches. */
export const flakyEngineLayer = (
  directory: InstanceDirectory,
  failures: Failures,
  executor: Layer.Layer<StepExecutor>,
  labels: Layer.Layer<LoopEffects> = LoopEffects.none,
) =>
  layerWithDatabase(flakyDatabase(directory, failures)).pipe(
    Layer.provide(executor),
    Layer.provide(conditionLayer(stillMatches)),
    Layer.provide(labels),
    Layer.provide(undeclaredPools),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );
