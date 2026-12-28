import { rawItemRef } from "@usine/core/item";
import { FactoryDepth } from "@usine/core/factory-event";
import type { CodeHost } from "@usine/executor";
import { configurationCodeHost } from "../../src/credentials.ts";
import { ConfigParser } from "@usine/config/parser";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine } from "@usine/engine/engine";
import { ItemProjectionReader, ItemProjectionWriter } from "@usine/engine/item-projection";
import { LoopSubscription, LoopSubscriptions } from "@usine/engine/loop-subscriptions";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "@usine/engine/repository-label-projection";
import { DateTime, Effect, Layer, Option } from "effect";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopName } from "@usine/core/loop";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { gitHubPluginName, payloadLabels } from "@usine/github/items";
import { gitHubApproval } from "@usine/plugin-github";
import { gitHubSourceStreams } from "@usine/plugin-github";
import { type SourceHandlers, TriggerIntakes } from "../../src/plugins/intake/intake.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { celWithStreams } from "./streams.ts";

/** The sources' failures and status reports, kept in memory. */
export const sourceStateLayer = Layer.mergeAll(SourceFailures.layer, SourceStatus.layer);

/**
 * Loop subscriptions kept in memory, as the engine stores them: `since` is the time a loop was
 * first subscribed or its key last changed. No unpause moves it.
 */
export const memoryLoopSubscriptions = Layer.sync(LoopSubscriptions)(() => {
  const stored = new Map<string, LoopSubscription>();
  return {
    subscribe: (triggers) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          triggers.map(({ loop, key }) => {
            const previous = stored.get(loop);
            const subscription =
              previous !== undefined && previous.key === key
                ? previous
                : LoopSubscription.make({ loop, key, since: now });
            stored.set(loop, subscription);
            return subscription;
          }),
        ),
      ),
    since: (loop) =>
      Effect.succeed(Option.map(Option.fromUndefinedOr(stored.get(loop)), ({ since }) => since)),
  };
});

/**
 * The trigger intake with the sources' failures and status reports and in-memory loop
 * subscriptions, which it also provides; its engine and configuration services come from the
 * test's dependencies.
 */
const intakeWithState = TriggerIntakes.layer.pipe(
  Layer.provideMerge(Layer.merge(sourceStateLayer, memoryLoopSubscriptions)),
);

export const intakeLayer = intakeWithState.pipe(Layer.provide(configurationCodeHost));

/** A run engine whose every operation is a test bug, except the ones a test replaces. */
export const unusedRunEngine = (
  overrides: Partial<RunEngine["Service"]> = {},
): RunEngine["Service"] => ({
  awaitingCi: Effect.succeed([]),
  expireCiRerunWatches: Effect.succeed([]),
  watchCiRerun: () => Effect.void,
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
  deferForUpgrade: () => Effect.void,
  handover: (meanwhile) => meanwhile,
  startedAt: DateTime.makeUnsafe("2026-08-24T12:00:00Z"),
  attemptPhases: Effect.succeed(new Map()),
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
  readonly host?: Layer.Layer<CodeHost>;
  readonly budgets: CycleBudgets["Service"];
  readonly runs: RunEngine["Service"];
  readonly items?: ItemProjectionWriter["Service"];
  readonly projections?: ItemProjectionReader["Service"];
}

/**
 * Provides the intake and the sources' state over `services`, the bundled stream catalog, the CEL
 * engine and the parser; labels are never stored.
 */
export const intakeTestLayer = ({
  budgets,
  runs,
  items,
  projections,
  host = configurationCodeHost,
}: IntakeServices) =>
  intakeWithState.pipe(
    Layer.provide(host),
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
            target: (id) => Effect.succeed({ kind: "item", id }),
            unsettled: () => Effect.succeed([]),
          },
        ),
        Layer.succeed(RepositoryLabelProjectionReader)({ get: () => Effect.succeedNone }),
        Layer.succeed(RepositoryLabelProjectionWriter)({ replace: () => Effect.succeed(true) }),
        ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams)),
      ),
    ),
  );

/** The handlers of the GitHub source that the intake calls, for the instance's identity `kind`. */
export const gitHubHandlers = (kind: GitHubIdentityKind): SourceHandlers => ({
  describe: ({ item, stream }) => Option.some(rawItemRef(item, gitHubPluginName, stream)),
  factoryDepth: () => Effect.succeed(FactoryDepth.make(0)),
  labels: Option.some(payloadLabels),
  approval: Option.some(gitHubApproval(kind)),
});

/**
 * Returns the GitHub source's intake for `instance`, of which `paused` are paused, after
 * reconciling its subscriptions as a poll does.
 */
export const openGitHubIntake = (instance: LoadedInstance, paused: ReadonlyArray<LoopName> = []) =>
  Effect.gen(function* () {
    const intakes = yield* TriggerIntakes;
    const subscriptions = yield* intakes.reconcile(gitHubPluginName, gitHubSourceStreams, {
      instance,
      paused: new Set(paused),
    });
    return intakes.make(gitHubPluginName, gitHubHandlers("app"), subscriptions);
  });
