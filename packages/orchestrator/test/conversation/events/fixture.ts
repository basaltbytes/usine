import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  ConfigurationStore,
  RuleSaver,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { UsineConfig, SupervisorRule } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { ConfigurationEntityId } from "@usine/core/configuration";
import { AnchorKind, AnchorReference } from "@usine/core/conversation";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import type { Subscription } from "../../../src/conversation/events/events.ts";
import { originOf } from "../../../src/conversation/events/origin.ts";
import type { Actor } from "../../../src/conversation/permissions/acting.ts";
import { sqliteEventJournalLayer } from "../../../src/conversation/sqlite/events.ts";
import { sqliteConversationStoreLayer } from "../../../src/conversation/sqlite/store.ts";
import { bundledRegistry } from "../../support/registry.ts";

export type Settings = NonNullable<(typeof UsineConfig.Encoded)["settings"]>;

export const conversationInstance = (
  settings: Settings,
  repositories: readonly [string, ...string[]] = ["acme/app"],
) =>
  Effect.map(
    Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: repositories.map((name) => ({ name })),
      projects: [{ id: "factory", name: "Factory", repositories }],
      settings,
    }),
    (config) =>
      LoadedInstance.make({
        config,
        agents: [],
        invalidAgents: [],
        loops: [],
        quarantinedLoops: [],
        warnings: [],
      }),
  ).pipe(Effect.orDie);

export const sqliteStores = Layer.merge(sqliteEventJournalLayer, sqliteConversationStoreLayer).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.orDie,
);

export const history = memoryConfigurationLayer.pipe(
  Layer.provide(ConfigParser.layer),
  Layer.provide(MarcbachmannCelLayer),
  Layer.provide(bundledRegistry([])),
);

export const saveRules = Effect.fn("Test.saveRules")(function* (
  instance: LoadedInstance,
  saver: Actor,
) {
  const settings = yield* ConfigurationStore;
  const current = yield* settings.read;
  return yield* settings
    .commit({
      expected: current.number,
      actor: Option.some(saver.member.login),
      message: Option.none(),
      changes: configurationDiff(
        Option.match(current.instance, { onNone: () => [], onSome: configurationEntities }),
        configurationEntities(instance),
      ),
    })
    .pipe(Effect.provideService(RuleSaver, saver));
});

export const withRules = (
  instance: LoadedInstance,
  rules: ReadonlyArray<{
    name: string;
    paused: boolean;
    instruction: string;
    scope?: (typeof SupervisorRule.Encoded)["scope"];
  }>,
) =>
  Effect.gen(function* () {
    const parsed = yield* Schema.decodeEffect(Schema.Array(SupervisorRule))(
      rules.map((rule) => ({
        scope: { _tag: "Project", project: "factory" },
        ...rule,
        trigger: { on: "usine.need", if: 'kind == "RunFailureNeed"' },
      })),
    );
    return LoadedInstance.make({
      ...instance,
      config: UsineConfig.make({ ...instance.config, rules: parsed }),
    });
  });

export const failureMatch = ({ rule, revision }: Subscription) => ({
  rule: ConfigurationEntityId.make(rule.name),
  revision,
  kind: AnchorKind.make("run"),
  reference: AnchorReference.make("broken"),
  item: ItemKey.make("broken"),
  generation: CycleGeneration.make(0),
  description: "RunFailureNeed",
  origin: originOf({ kind: "run", id: RunId.make("broken") }),
  changedAt: DateTime.makeUnsafe(0),
});
