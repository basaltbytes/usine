import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, expect, it } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Logger, Option } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteConfigurationLayer } from "../../src/configuration/sqlite/store.ts";
import {
  configurationDiff,
  configurationEntities,
  ConfigurationChange,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "../../src/configuration/store.ts";
import { InstancePath } from "../../src/file.ts";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { testParserLayer } from "../support/streams.ts";
import { metadata, parser, zero } from "./support.ts";

/** Returns the layer of the configuration database in a new directory and an effect that opens its store. */
const database = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const open = Effect.map(
    Layer.build(
      sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
    ),
    (services) => Context.get(services, ConfigurationStore),
  );
  return { sqlite, open };
});

const agent = (name: string, harness: string, effort: string, decision: string) =>
  parser.parseAgentFile(
    InstancePath.make(`agents/${name}.md`),
    `---\nharness: ${harness}\nmodel: openai/gpt-test\neffort: ${effort}\ndecision: { model: openai/gpt-test, effort: ${decision} }\n---\nWork.\n`,
  );

/** Saves the first revision of `store`: `agents`, and the settings of `usineYaml`. */
const saveFirst = Effect.fnUntraced(function* (
  store: ConfigurationStore["Service"],
  usineYaml: string,
  agents: LoadedInstance["agents"],
) {
  const instance = LoadedInstance.make({
    config: yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), usineYaml),
    agents,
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
});

/** Returns the effort of the supervisor, and of each agent and its decisions. */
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

it.live("replaces stored efforts once with the values that earlier versions sent", () =>
  Effect.gen(function* () {
    const { sqlite, open } = yield* database;
    const logs: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Info") logs.push(message);
    });
    const store = yield* open.pipe(Effect.withLogger(logger));
    const skipped = "Skipping the one-time upgrade of stored efforts";
    expect(logs).toContainEqual([skipped, { reason: "the store has no configuration" }]);
    yield* saveFirst(
      store,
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
      [
        yield* agent("claude", "claude", "minimal", "minimal"),
        yield* agent("claude-decision", "claude", "high", "minimal"),
        yield* agent("codex", "codex", "off", "off"),
        yield* agent("codex-own", "codex", "off", "high"),
        yield* agent("opencode", "opencode", "off", "off"),
        yield* agent("thinking-off", "claude", "off", "off"),
      ],
    );

    // An earlier version has no record of the upgrade.
    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    const upgraded = yield* open.pipe(Effect.withLogger(logger));
    const replaced = yield* efforts(upgraded);
    expect(replaced).toEqual({
      supervisor: Option.some("low"),
      agents: {
        claude: ["low", "low"],
        "claude-decision": ["high", "low"],
        codex: ["none", "none"],
        "codex-own": ["none", "high"],
        opencode: ["none", "none"],
        "thinking-off": ["off", "off"],
      },
    });
    const revision = yield* upgraded.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(revision));
    const entities = revision.value.changes.map(({ key }) => key.key);
    expect([...entities].sort()).toEqual([
      "agent:claude",
      "agent:claude-decision",
      "agent:codex",
      "agent:codex-own",
      "agent:opencode",
      "settings:instance",
    ]);
    assert(Option.isSome(revision.value.message));
    expect(revision.value.message.value).toContain(
      "minimal with low for Claude Code, and off with none for Codex and OpenCode",
    );
    expect(logs).toContainEqual([
      "Replaced stored efforts with the values that usine sent",
      { revision: 2, entities },
    ]);

    // An upgrade that finds no effort to replace adds no revision.
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    const unchanged = yield* open.pipe(Effect.withLogger(logger));
    const next = yield* unchanged.revision(ConfigurationRevisionNumber.make(3));
    expect(next).toEqual(Option.none());
    expect(logs).toContainEqual([
      skipped,
      { reason: "no stored effort needs a replacement", revision: 2 },
    ]);

    // A later save of the same text keeps it across restarts.
    const codex = revision.value.changes.find(({ key }) => key.key === "agent:codex");
    assert(codex !== undefined);
    yield* upgraded.commit({
      expected: ConfigurationRevisionNumber.make(2),
      changes: [ConfigurationChange.make({ ...codex, before: codex.after, after: codex.before })],
      ...metadata,
    });
    const restarted = yield* open;
    expect((yield* efforts(restarted)).agents.codex).toEqual(["off", "off"]);

    // A failed upgrade stops the start with an error that names the step.
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    yield* sql`UPDATE usine_configuration_entities SET value = '{' WHERE key = 'agent:codex'`;
    const failed = yield* open.pipe(Effect.flip);
    assert(failed._tag === "ConfigurationStoreError");
    expect(failed.operation).toBe("upgrade stored efforts");
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

// Pi runs only on a local worker, and OpenCode needs an API key, so no instance has both.
it.live("keeps Pi's stored efforts and a plugin's settings as written", () =>
  Effect.gen(function* () {
    const { sqlite, open } = yield* database;
    const store = yield* open;
    yield* saveFirst(
      store,
      `version: 1
repos: []
workers:
  - { name: local, kind: local }
plugins:
  review:
    package: "@acme/usine-review"
    settings: { supervisor: { harness: claude, effort: minimal } }
`,
      [
        yield* agent("codex-decision", "codex", "high", "off"),
        yield* agent("pi", "pi", "off", "minimal"),
      ],
    );
    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    const upgraded = yield* open;
    const kept = yield* efforts(upgraded);
    expect(kept).toEqual({
      supervisor: Option.none(),
      agents: { "codex-decision": ["high", "none"], pi: ["off", "minimal"] },
    });
    const revision = yield* upgraded.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(revision));
    expect(revision.value.changes.map(({ key }) => key.key)).toEqual(["agent:codex-decision"]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
