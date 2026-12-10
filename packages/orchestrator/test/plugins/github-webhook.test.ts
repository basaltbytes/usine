import { assert, describe, it } from "@effect/vitest";
import { ConfigParser } from "@usine/config/parser";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import { RunEngine } from "@usine/engine/engine";
import {
  GitHubPolling,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import type { WebhookDelivery } from "@usine/plugin/webhook";
import { Clock, DateTime, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { GitHubTokenRecord } from "../../src/github-client/token.ts";
import { GitHubSourceAccess, gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { GitHubPollReports } from "../../src/plugins/bundled/github/reports.ts";
import { gitHubPluginName } from "../../src/plugins/bundled/github/source.ts";
import { WebhookHealth } from "../../src/plugins/bundled/github/webhooks.ts";
import { bundledSettingsLayer } from "../../src/plugins/bundled/settings.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { idleCiMonitor } from "../support/ci.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { appIdentityKind } from "../support/github-app.ts";
import { intakeLayer, unusedRunEngine } from "../support/intake.ts";
import {
  emptyCycleBudgets,
  inertLabelReconcilerLayer,
  itemProjectionReaderLayer,
  itemProjectionWriterLayer,
  loopControlLayer,
  repositoryLabelProjectionReaderLayer,
  repositoryLabelProjectionWriterLayer,
  unmovedBaseRefHead,
} from "../support/polling.ts";
import { celWithStreams } from "../support/streams.ts";
import { instanceWith, repository, supervisedRuntime } from "./support.ts";

/** An `issues` delivery that names the registered repository. */
const issuesDelivery: WebhookDelivery = {
  headers: { "x-github-event": "issues" },
  body: new TextEncoder().encode(`{"repository":{"full_name":"${repository}"}}`),
  receivedAt: DateTime.makeUnsafe(0),
};

/** A `GitHubPolling` whose repositories never change, and that records each repository it reads. */
const recordingPolling = (reads: Ref.Ref<ReadonlyArray<RepositoryName>>) =>
  Layer.succeed(GitHubPolling)({
    itemLabels: () => Effect.die("unused item labels"),
    baseRefHead: unmovedBaseRefHead,
    missingIssues: () => Effect.succeed([]),
    labels: () =>
      Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
    changes: (read, cursor) =>
      Ref.update(reads, (all) => [...all, read]).pipe(
        Effect.as(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
      ),
    snapshot: () => Effect.die("no item changed"),
  });

/** Yields until `done` holds, at most 500 times, and returns whether it held. */
const yieldUntil = (done: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 500; turn++) {
      if (yield* done) return true;
      yield* Effect.yieldNow;
    }
    return yield* done;
  });

describe("The bundled GitHub plugin's delivered handler", () => {
  it.effect(
    "records a signal for the registered repository that a delivery names, and re-reads it before the next poll",
    () =>
      Effect.gen(function* () {
        const instance = yield* instanceWith([]);
        const reads = yield* Ref.make<ReadonlyArray<RepositoryName>>([]);
        const repositoryReads = Effect.map(
          Ref.get(reads),
          (all) =>
            all.filter(
              (read) => canonicalRepositoryName(read) === canonicalRepositoryName(repository),
            ).length,
        );
        const instances = fixedInstanceLayer(instance);
        // The orchestrator's services that the composition root lends the plugin.
        const access = GitHubSourceAccess.layer.pipe(
          Layer.provide(WebhookHealth.layer),
          Layer.provide(intakeLayer),
          Layer.provide(
            Layer.mergeAll(
              instances,
              appIdentityKind,
              recordingPolling(reads),
              idleCiMonitor,
              inertLabelReconcilerLayer,
              loopControlLayer(),
              GitHubPollReports.layer,
              GitHubBackoff.layer,
              GitHubTokenRecord.layer,
              Layer.succeed(CycleBudgets)(emptyCycleBudgets),
              Layer.succeed(RunEngine)(unusedRunEngine()),
              itemProjectionReaderLayer,
              itemProjectionWriterLayer,
              repositoryLabelProjectionReaderLayer,
              repositoryLabelProjectionWriterLayer,
              ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams)),
            ),
          ),
        );
        const { layer } = supervisedRuntime(
          [gitHubPlugin],
          instance,
          [],
          undefined,
          bundledSettingsLayer.pipe(Layer.provide(instances)),
        );
        yield* Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          const sources = yield* TriggerSources;
          const status = yield* SourceStatus;
          yield* Effect.forkScoped(supervisor.run);
          const polled = yield* yieldUntil(Effect.map(repositoryReads, (count) => count > 0));
          assert.isTrue(polled, "the source's first full poll reads the repository");
          const before = yield* repositoryReads;
          yield* TestClock.adjust("1 second");

          yield* sources.delivered(gitHubPluginName, issuesDelivery);

          const reread = yield* yieldUntil(Effect.map(repositoryReads, (count) => count > before));
          assert.isTrue(reread, "the delivery queues a re-read of the repository");
          // `instanceWith` keeps the default 60-second poll interval.
          const now = yield* Clock.currentTimeMillis;
          assert.isBelow(now, 60_000, "the re-read isn't the next regular poll");
          const report = yield* status.report(gitHubPluginName);
          const signalAt = Option.flatMap(
            Option.fromUndefinedOr(report.repositories.get(canonicalRepositoryName(repository))),
            (status) => status.signalAt,
          );
          assert.deepStrictEqual(signalAt, Option.some(DateTime.makeUnsafe(1_000)));
        }).pipe(Effect.provide(layer.pipe(Layer.provide(access))));
      }).pipe(Effect.scoped),
  );
});
