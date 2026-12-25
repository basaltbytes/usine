import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, expect, it } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteConfigurationLayer } from "../../src/configuration/sqlite/store.ts";
import {
  configurationDiff,
  configurationEntities,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "../../src/configuration/store.ts";
import { effortUpgrade } from "../../src/configuration/upgrade.ts";
import { InstancePath } from "../../src/file.ts";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { testParserLayer } from "../support/streams.ts";
import { metadata, parser, zero } from "./support.ts";

it("leaves the stored efforts of a Pi agent, whose values Pi reads itself", () => {
  const entity = ConfigurationEntity.make({
    key: ConfigurationEntityKey.make({
      kind: "agent",
      identifier: ConfigurationEntityId.make("pi"),
    }),
    value: { harness: "pi", effort: "off", decision: { model: "gpt-test", effort: "minimal" } },
  });
  expect(effortUpgrade([entity])).toEqual([]);
});

it.live("replaces stored efforts once with the values that earlier versions sent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
    const open = Effect.map(
      Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
      ),
      (services) => Context.get(services, ConfigurationStore),
    );
    const agent = (name: string, harness: string, effort: string) =>
      parser.parseAgentFile(
        InstancePath.make(`agents/${name}.md`),
        `---\nharness: ${harness}\nmodel: openai/gpt-test\neffort: ${effort}\ndecision: { model: openai/gpt-test, effort: ${effort} }\n---\nWork.\n`,
      );
    const efforts = Effect.fnUntraced(function* (store: ConfigurationStore["Service"]) {
      const { instance } = yield* store.read;
      assert(Option.isSome(instance));
      return {
        supervisor: Option.map(instance.value.config.settings.supervisor, ({ effort }) => effort),
        agents: Object.fromEntries(
          instance.value.agents.map(({ name, effort, decision }) => [
            name,
            [effort, ...Option.toArray(Option.map(decision, (brain) => brain.effort))],
          ]),
        ),
      };
    });
    const store = yield* open;
    const instance = LoadedInstance.make({
      config: yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        `version: 1
repos: []
workers:
  - name: pool
    kind: ssh
    root: /srv/usine
    provisioner: { provider: boxd, token_env: BOXD_API_KEY, snapshot: usine-attempt }
settings:
  supervisor: { harness: claude, model: claude-sonnet-5-5, effort: minimal }
`,
      ),
      agents: [
        yield* agent("claude", "claude", "minimal"),
        yield* agent("codex", "codex", "off"),
        yield* agent("opencode", "opencode", "off"),
        yield* agent("thinking-off", "claude", "off"),
      ],
      loops: [],
      warnings: [],
      invalidAgents: [],
      quarantinedLoops: [],
    });
    yield* store.commit({
      expected: zero,
      changes: configurationDiff([], configurationEntities(instance)),
      ...metadata,
    });

    // An earlier version has no record of the upgrade.
    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    const upgraded = yield* open;
    const replaced = yield* efforts(upgraded);
    expect(replaced).toEqual({
      supervisor: Option.some("low"),
      agents: {
        claude: ["low", "low"],
        codex: ["none", "none"],
        opencode: ["none", "none"],
        "thinking-off": ["off", "off"],
      },
    });
    const revision = yield* upgraded.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(revision));
    expect(revision.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "agent:claude",
      "agent:codex",
      "agent:opencode",
      "settings:instance",
    ]);

    // A later save of the same text keeps it across restarts.
    const [, codex] = revision.value.changes.filter(({ key }) => key.kind === "agent");
    assert(codex !== undefined);
    yield* upgraded.commit({
      expected: ConfigurationRevisionNumber.make(2),
      changes: [ConfigurationChange.make({ ...codex, before: codex.after, after: codex.before })],
      ...metadata,
    });
    const restarted = yield* open;
    expect((yield* efforts(restarted)).agents.codex).toEqual(["off", "off"]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
