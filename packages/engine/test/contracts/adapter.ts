import type { PoolDescriptor } from "@usine/core/agent/pool";
import { Context, Effect, type Layer, type Scope } from "effect";

import type { ActivityLog } from "../../src/activity/activity.ts";
import type { AttentionAcknowledgements } from "../../src/attention/attention.ts";
import type { BoardMoves } from "../../src/board-moves/board-moves.ts";
import type { PullRequestMerges } from "../../src/pull-request-merges/pull-request-merges.ts";
import type { CursorStore } from "../../src/cursor/cursor.ts";
import type { CycleBudgets } from "../../src/cycle-budget/cycle-budget.ts";
import type { EnginePersistenceError } from "../../src/engine/error.ts";
import type {
  ItemProjectionReader,
  ItemProjectionWriter,
} from "../../src/item-projection/item-projection.ts";
import type { LoopControl } from "../../src/loop-control/loop-control.ts";
import type { EffectApplications, LoopLabelRecord } from "../../src/effects/effects.ts";
import type { LoopSubscriptions } from "../../src/loop-subscriptions/loop-subscriptions.ts";
import type {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "../../src/repository-label-projection/repository-label-projection.ts";
import type { RunReader } from "../../src/run-reader/run-reader.ts";
import type { RunStore } from "../../src/store/store.ts";

export class WriteFailures extends Context.Service<
  WriteFailures,
  {
    readonly rejectAttemptInsert: Effect.Effect<
      Effect.Effect<void, EnginePersistenceError>,
      EnginePersistenceError
    >;
    /** Rejects the write that follows the attempt and its activity entry in the same transaction. */
    readonly rejectMomentInsert: Effect.Effect<
      Effect.Effect<void, EnginePersistenceError>,
      EnginePersistenceError
    >;
    readonly rejectActivityInsert: Effect.Effect<
      Effect.Effect<void, EnginePersistenceError>,
      EnginePersistenceError
    >;
    readonly rejectRunUpdate: Effect.Effect<
      Effect.Effect<void, EnginePersistenceError>,
      EnginePersistenceError
    >;
  }
>()("@usine/engine/test/contracts/adapter/WriteFailures") {}

export class SeedLabelChange extends Context.Service<
  SeedLabelChange,
  (change: LoopLabelRecord) => Effect.Effect<void, EnginePersistenceError>
>()("@usine/engine/test/contracts/adapter/SeedLabelChange") {}

export type PersistencePorts =
  | SeedLabelChange
  | ActivityLog
  | AttentionAcknowledgements
  | BoardMoves
  | PullRequestMerges
  | CursorStore
  | CycleBudgets
  | ItemProjectionReader
  | ItemProjectionWriter
  | LoopControl
  | EffectApplications
  | LoopSubscriptions
  | RepositoryLabelProjectionReader
  | RepositoryLabelProjectionWriter
  | RunReader
  | RunStore
  | WriteFailures;

/** A source reports the size of a pull request in the `size` of its item's payload. */
export interface PersistenceFixture {
  /** Opens the same store in a fresh scope, preserving committed records, with no pool declared. */
  readonly open: Layer.Layer<PersistencePorts, EnginePersistenceError>;
  /** Opens the store as `open` does, with `pools` declared. */
  readonly openDeclaring: (
    pools: ReadonlyArray<PoolDescriptor>,
  ) => Layer.Layer<PersistencePorts, EnginePersistenceError>;
}

export interface PersistenceAdapter {
  readonly name: string;
  /** Allocates isolated storage and removes it after the test. */
  readonly fixture: Effect.Effect<PersistenceFixture, EnginePersistenceError, Scope.Scope>;
}

export const withPersistence = <A, E, R>(
  adapter: PersistenceAdapter,
  work: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fixture = yield* adapter.fixture;
    return yield* work.pipe(Effect.provide(fixture.open));
  }).pipe(Effect.scoped);
