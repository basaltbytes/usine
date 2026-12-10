import { ConfigParser } from "@usine/config/parser";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine } from "@usine/engine/engine";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "@usine/engine/repository-label-projection";
import { Effect, Layer } from "effect";
import { TriggerIntakes } from "../../src/plugins/intake/intake.ts";
import { SourceFailures } from "../../src/plugins/source-failures.ts";
import { SourceStatus } from "../../src/plugins/source-status.ts";
import { celWithStreams } from "./streams.ts";

/** The sources' failures and status reports, kept in memory. */
export const sourceStateLayer = Layer.mergeAll(SourceFailures.layer, SourceStatus.layer);

/**
 * The trigger intake with the sources' failures and status reports, which it also provides; its
 * engine and configuration services come from the test's dependencies.
 */
export const intakeLayer = TriggerIntakes.layer.pipe(Layer.provideMerge(sourceStateLayer));

/** A run engine whose every operation is a test bug, except the ones a test replaces. */
export const unusedRunEngine = (
  overrides: Partial<RunEngine["Service"]> = {},
): RunEngine["Service"] => ({
  awaitingCi: Effect.succeed([]),
  settleCi: () => Effect.void,
  resolveFailure: () => Effect.void,
  pickOutcome: () => Effect.void,
  intervene: () => Effect.void,
  approve: () => Effect.die("unused"),
  cancel: () => Effect.die("unused"),
  discardLeftovers: () => Effect.die("unused"),
  inspect: () => Effect.die("unused"),
  reconcile: Effect.die("unused"),
  admitCiFixes: Effect.die("unused"),
  drain: Effect.void,
  waitForUpgrade: () => Effect.void,
  cancelUpgrade: Effect.void,
  upgradeDrain: Effect.succeedNone,
  capacityWaits: Effect.succeed([]),
  retry: () => Effect.die("unused"),
  runAgain: () => Effect.die("unused"),
  revoke: () => Effect.succeed([]),
  submit: () => Effect.die("unused"),
  transcript: () => Effect.die("unused"),
  ...overrides,
});

/** The services an intake reads and writes, for a test that replaces some of them. */
export interface IntakeServices {
  readonly budgets: CycleBudgets["Service"];
  readonly runs: RunEngine["Service"];
  readonly items?: ItemProjectionWriter["Service"];
  readonly projections?: ItemProjectionReader["Service"];
}

/**
 * Provides the intake and the sources' state over `services`, the bundled stream catalog, the CEL
 * engine and the parser; labels are never stored.
 */
export const intakeTestLayer = ({ budgets, runs, items, projections }: IntakeServices) =>
  intakeLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CycleBudgets)(budgets),
        Layer.succeed(RunEngine)(runs),
        Layer.succeed(ItemProjectionWriter)(
          items ?? { upsert: () => Effect.succeed(true), markGone: () => Effect.succeed(true) },
        ),
        Layer.succeed(ItemProjectionReader)(
          projections ?? {
            get: () => Effect.succeedNone,
            list: () => Effect.succeed([]),
            unsettled: () => Effect.succeed([]),
          },
        ),
        Layer.succeed(RepositoryLabelProjectionReader)({ get: () => Effect.succeedNone }),
        Layer.succeed(RepositoryLabelProjectionWriter)({ replace: () => Effect.succeed(true) }),
        ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams)),
      ),
    ),
  );
