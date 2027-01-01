import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, expect, it } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Logger, Option, Tracer } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteConfigurationLayer } from "../../src/configuration/sqlite/store.ts";
import {
  configurationDiff,
  configurationEntities,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "../../src/configuration/store.ts";
import { InstancePath } from "../../src/file.ts";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { formatRevisionEntity } from "../../src/configuration/format.ts";
import { OPTIONS_UPGRADE_MESSAGE } from "../../src/configuration/upgrade.ts";
import { RETIRED_EFFORT_MESSAGE } from "../../src/brain-form.ts";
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
    `---\nharness: ${harness}\nmodel: openai/gpt-test\noptions: { effort: ${effort} }\ndecision: { model: openai/gpt-test, options: { effort: ${decision} } }\n---\nWork.\n`,
  );

const instanceOf = Effect.fnUntraced(function* (
  usineYaml: string,
  agents: LoadedInstance["agents"],
) {
  return LoadedInstance.make({
    config: yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), usineYaml),
    agents,
    loops: [],
    warnings: [],
    invalidAgents: [],
    quarantinedLoops: [],
  });
});

/** Saves the first revision of `store`: `agents`, and the settings of `usineYaml`. */
const saveFirst = Effect.fnUntraced(function* (
  store: ConfigurationStore["Service"],
  usineYaml: string,
  agents: LoadedInstance["agents"],
) {
  const instance = yield* instanceOf(usineYaml, agents);
  yield* store.commit({
    expected: zero,
    changes: configurationDiff([], configurationEntities(instance)),
    ...metadata,
  });
});

/**
 * Makes the database one of an earlier version: each stored brain has the `effort` key, and the
 * database records no upgrade after `applied`.
 */
const earlierVersion = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, applied = 0) {
  for (const brain of ["$.value", "$.value.decision", "$.value.settings.supervisor"])
    yield* sql`
      UPDATE usine_configuration_entities
      SET value = json_remove(
        json_set(value, ${`${brain}.effort`}, json_extract(value, ${`${brain}.options.effort`})),
        ${`${brain}.options`}
      )
      WHERE json_extract(value, ${`${brain}.options.effort`}) IS NOT NULL
    `;
  yield* sql`DELETE FROM usine_configuration_upgrades WHERE migration_id > ${applied}`;
});

/** Runs `open` and returns its store with the attributes of each span of an upgrade of the brains. */
const upgradeSpans = Effect.fnUntraced(function* <A, E, R>(open: Effect.Effect<A, E, R>) {
  const native = yield* Effect.tracer;
  const spans: Array<Tracer.Span> = [];
  const recording = Tracer.make({
    span: (options) => {
      const span = native.span(options);
      if (span.name === "ConfigurationStore.upgradeBrains") spans.push(span);
      return span;
    },
  });
  const store = yield* open.pipe(Effect.withTracer(recording));
  return { store, spans: spans.map(({ attributes }) => Object.fromEntries(attributes)) };
});

/** Returns the effort of the supervisor, and of each agent and its decisions. */
const efforts = Effect.fnUntraced(function* (store: ConfigurationStore["Service"]) {
  const { instance } = yield* store.read;
  assert(Option.isSome(instance));
  return {
    supervisor: Option.map(
      instance.value.config.settings.supervisor,
      ({ options }) => options.effort,
    ),
    agents: Object.fromEntries(
      instance.value.agents.map(({ name, options, decision }) => [
        name,
        [options.effort, ...Option.toArray(Option.map(decision, (brain) => brain.options.effort))],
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
    const first = yield* upgradeSpans(open.pipe(Effect.withLogger(logger)));
    const { store } = first;
    expect(first.spans).toMatchObject([{ upgrade: "sent efforts" }, { upgrade: "options" }]);
    const skipped = "Skipping a one-time upgrade of stored brains";
    for (const upgrade of ["sent efforts", "options"])
      expect(logs).toContainEqual([skipped, { upgrade, reason: "the store has no configuration" }]);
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
  supervisor: { harness: claude, model: claude-sonnet-5-5, options: { effort: minimal } }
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

    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    yield* earlierVersion(sql);
    const second = yield* upgradeSpans(open.pipe(Effect.withLogger(logger)));
    const upgraded = second.store;
    expect(second.spans).toMatchObject([
      { upgrade: "sent efforts", revision: 2 },
      { upgrade: "options", revision: 3 },
    ]);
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
      "Upgraded the stored brains",
      { upgrade: "sent efforts", revision: 2, entities },
    ]);

    // An upgrade that finds no brain to rewrite adds no revision.
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    const unchanged = yield* upgradeSpans(open.pipe(Effect.withLogger(logger)));
    expect(unchanged.spans).toMatchObject([
      { upgrade: "sent efforts", revision: 3 },
      { upgrade: "options", revision: 3 },
    ]);
    const { number } = yield* unchanged.store.read;
    expect(number).toEqual(3);
    for (const upgrade of ["sent efforts", "options"])
      expect(logs).toContainEqual([
        skipped,
        { upgrade, reason: "no stored brain needs it", revision: 3 },
      ]);

    // A later save of the same text keeps it across restarts.
    const moved = yield* upgraded.revision(ConfigurationRevisionNumber.make(3));
    assert(Option.isSome(moved));
    const codex = moved.value.changes.find(({ key }) => key.key === "agent:codex");
    assert(codex !== undefined);
    const off = yield* agent("codex", "codex", "off", "off");
    const written = yield* instanceOf(
      "version: 1\nrepos: []\nworkers: [{ name: local, kind: local }]\n",
      [off],
    );
    const asWritten = configurationEntities(written).find(({ key }) => key.key === "agent:codex");
    assert(asWritten !== undefined);
    yield* upgraded.commit({
      expected: ConfigurationRevisionNumber.make(3),
      changes: [
        ConfigurationChange.make({
          key: codex.key,
          before: codex.after,
          after: Option.some(asWritten.value),
        }),
      ],
      ...metadata,
    });
    const restarted = yield* open;
    expect((yield* efforts(restarted)).agents.codex).toEqual(["off", "off"]);

    // A failed upgrade stops the start with an error that names the step.
    yield* sql`DROP TABLE usine_configuration_upgrades`;
    yield* sql`UPDATE usine_configuration_entities SET value = '{' WHERE key = 'agent:codex'`;
    const failed = yield* open.pipe(Effect.flip);
    assert(failed._tag === "ConfigurationStoreError");
    expect(failed.operation).toBe("upgrade stored brains");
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
    yield* earlierVersion(Context.get(services, SqlClient.SqlClient));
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

// Catches an upgrade that misses a place with a brain, loses an effort, or runs at every start.
it.live("moves the effort of every stored brain under options once", () =>
  Effect.gen(function* () {
    const { sqlite, open } = yield* database;
    const store = yield* open;
    yield* saveFirst(
      store,
      `version: 1
repos: []
workers:
  - { name: local, kind: local }
settings:
  supervisor: { harness: claude, model: claude-sonnet-5-5, options: { effort: persistent } }
`,
      [yield* agent("claude", "claude", "high", "minimal")],
    );
    const services = yield* Layer.build(sqlite);
    const sql = Context.get(services, SqlClient.SqlClient);
    // The database already had the earlier upgrade, as version 0.11 pre-releases left it.
    yield* earlierVersion(sql, 1);

    const upgraded = yield* open;
    const moved = yield* efforts(upgraded);
    expect(moved).toEqual({
      supervisor: Option.some("persistent"),
      agents: { claude: ["high", "minimal"] },
    });
    const revision = yield* upgraded.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(revision));
    expect(revision.value.message).toEqual(Option.some(OPTIONS_UPGRADE_MESSAGE));
    expect(OPTIONS_UPGRADE_MESSAGE).toContain("under options");
    expect(
      revision.value.changes.map(({ key, before, after }) => ({
        key: key.key,
        before,
        after,
      })),
    ).toEqual([
      {
        key: "settings:instance",
        before: Option.some(
          expect.objectContaining({
            settings: expect.objectContaining({
              supervisor: {
                harness: "claude",
                model: "claude-sonnet-5-5",
                effort: "persistent",
              },
            }),
          }),
        ),
        after: Option.some(
          expect.objectContaining({
            settings: expect.objectContaining({
              supervisor: {
                harness: "claude",
                model: "claude-sonnet-5-5",
                options: { effort: "persistent" },
              },
            }),
          }),
        ),
      },
      {
        key: "agent:claude",
        before: Option.some(
          expect.objectContaining({
            effort: "high",
            decision: { model: "openai/gpt-test", effort: "minimal" },
          }),
        ),
        after: Option.some({
          name: "claude",
          harness: "claude",
          model: "openai/gpt-test",
          options: { effort: "high" },
          decision: { model: "openai/gpt-test", options: { effort: "minimal" } },
          persona: "Work.\n",
        }),
      },
    ]);

    // The history shows the file as it was before the upgrade, not YAML of its JSON.
    const change = revision.value.changes.find(({ key }) => key.kind === "agent");
    assert(change !== undefined && Option.isSome(change.before));
    const text = yield* formatRevisionEntity(
      ConfigurationEntity.make({ key: change.key, value: change.before.value }),
    );
    expect(text).toBe(
      "---\nharness: claude\nmodel: openai/gpt-test\ndecision:\n  model: openai/gpt-test\n  effort: minimal\neffort: high\n---\nWork.\n",
    );

    const restarted = yield* open;
    const { number } = yield* restarted.read;
    expect(number).toEqual(2);

    // A revert would store the key that no configuration has now.
    const undone = yield* restarted
      .commit({
        expected: ConfigurationRevisionNumber.make(2),
        changes: revision.value.changes.map(({ key, before, after }) =>
          ConfigurationChange.make({ key, before: after, after: before }),
        ),
        ...metadata,
      })
      .pipe(Effect.flip);
    assert(undone._tag === "ConfigurationInvalid");
    expect(
      undone.problems.flatMap(({ details }) =>
        (details ?? []).map(({ path, message }) => [path, message]),
      ),
    ).toEqual([
      [["settings", "supervisor", "effort"], RETIRED_EFFORT_MESSAGE],
      [["effort"], RETIRED_EFFORT_MESSAGE],
      [["decision", "effort"], RETIRED_EFFORT_MESSAGE],
    ]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
