import { assert, describe, it } from "@effect/vitest";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { PluginGitHub } from "@usine/github/plugin";
import {
  GitHubPolling,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import type { WebhookDelivery } from "@usine/plugin/webhook";
import { Clock, ConfigProvider, DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PluginEntries } from "@usine/config/plugin";
import { TestClock } from "effect/testing";
import { GitHubBackoff } from "../../src/github-client/backoff.ts";
import { gitHubHostService } from "../../src/github-client/github-client.ts";
import { gitHubPlugin } from "@usine/plugin-github";
import { gitHubPluginName } from "@usine/github/items";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { SourceStatus } from "../../src/plugins/source/status.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { testPluginGitHubLayer, unmovedBaseRefHead } from "../support/polling.ts";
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
    checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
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
        const base = yield* instanceWith([]);
        // The plugin takes deliveries at its endpoint only with `webhooks.mode: endpoint`, which
        // needs the webhook secret.
        const plugins = yield* Schema.decodeEffect(PluginEntries)({
          github: {
            secrets: { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" },
            webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
          },
        });
        const instance = LoadedInstance.make({
          ...base,
          config: UsineConfig.make({ ...base.config, plugins }),
        });
        const reads = yield* Ref.make<ReadonlyArray<RepositoryName>>([]);
        const repositoryReads = Effect.map(
          Ref.get(reads),
          (all) =>
            all.filter(
              (read) => canonicalRepositoryName(read) === canonicalRepositoryName(repository),
            ).length,
        );
        const instances = fixedInstanceLayer(instance);
        // The plugin reaches GitHub only through the `github` host service that it lists.
        const client = yield* Effect.service(PluginGitHub).pipe(
          Effect.provide(
            testPluginGitHubLayer.pipe(
              Layer.provide(Layer.mergeAll(recordingPolling(reads), GitHubBackoff.layer)),
            ),
          ),
        );
        const { layer } = supervisedRuntime(
          [gitHubPlugin],
          instance,
          [gitHubHostService(client)],
          undefined,
          PluginSettingsSource.configured.pipe(Layer.provide(instances)),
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
        }).pipe(Effect.provide(layer));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { USINE_GITHUB_WEBHOOK_SECRET: "webhook-secret" } }),
          ),
        ),
      ),
  );
});
