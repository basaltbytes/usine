import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, expect, it } from "@effect/vitest";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { LABEL_WITHOUT_PROJECT_MESSAGE, replay } from "../src/configuration/commit.ts";
import {
  sqliteConfigurationLayer,
  UNMOVED_LABEL_MESSAGE,
} from "../src/configuration/sqlite/store.ts";
import {
  commit,
  Configuration,
  ConfigurationChange,
  configurationDiff,
  configurationEntities,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
  ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  revertConfiguration,
  validateConfiguration,
} from "../src/configuration/store.ts";
import { InstancePath } from "../src/file.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { makeConfigParser } from "../src/parser.ts";
import { testParserLayer, testStreamCatalog } from "./support/streams.ts";
import { labelsForRepository, migrateProjects } from "../src/project/operations.ts";

const parser = makeConfigParser(makeExpressionEngine(), testStreamCatalog);

const metadata = {
  actor: Option.some(OperatorLogin.make("operator")),
  message: Option.some("Initial configuration"),
  time: DateTime.makeUnsafe("2026-12-04T12:00:00Z"),
};
const zero = ConfigurationRevisionNumber.make(0);

/**
 * Two projects and a repository in neither. Alpha's lanes use `ready` and its loop triggers on
 * `bug`; beta's loop compares a label with `ready` in its condition.
 */
const instance = (labels: { readonly alpha: string; readonly beta: string }) =>
  Effect.gen(function* () {
    const config = yield* parser.parseUsineYaml(
      InstancePath.make("usine.yaml"),
      `version: 2
repos: [{ name: acme/one }, { name: acme/two }, { name: acme/alone }]
projects:
  - id: alpha
    name: Alpha
    repositories: [acme/one]
    lanes:
      - name: Ready
        sources: [{ label: ready }]
    labels: ${labels.alpha}
  - id: beta
    name: Beta
    repositories: [acme/two]
    labels: ${labels.beta}
`,
    );
    const agent = yield* parser.parseAgentFile(
      InstancePath.make("agents/developer.md"),
      "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nImplement the issue.\n",
    );
    const fix = yield* parser.parseLoopFile(
      InstancePath.make("projects/alpha/loops/fix.md"),
      "---\ntrigger: { on: github.issue, label: bug }\nagent: developer\n---\nFix it.\n",
    );
    const triage = yield* parser.parseLoopFile(
      InstancePath.make("projects/beta/loops/triage.md"),
      "---\ntrigger:\n  on: github.issue\n  if: \"item.labels.nodes.exists(label, label.name == 'Ready')\"\nagent: developer\n---\nTriage it.\n",
    );
    const loops = [fix, triage];
    const warnings = yield* parser.configWarnings(config, loops);
    return LoadedInstance.make({
      config,
      agents: [agent],
      loops,
      warnings,
      invalidAgents: [],
      quarantinedLoops: [],
    });
  });

const labelKey = (identifier: string) =>
  ConfigurationEntityKey.make({
    kind: "label",
    identifier: ConfigurationEntityId.make(identifier),
  });
const labelEntity = (identifier: string, value: Schema.Json) =>
  ConfigurationEntity.make({ key: labelKey(identifier), value });
const addedEntity = (kind: ConfigurationEntityKind, identifier: string, value: Schema.Json) =>
  ConfigurationChange.make({
    key: ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) }),
    before: Option.none(),
    after: Option.some(value),
  });
const added = (identifier: string, value: Schema.Json) => addedEntity("label", identifier, value);
const problemsOf = (entities: ReadonlyArray<ConfigurationEntity>) =>
  validateConfiguration(parser, entities).pipe(
    Effect.flip,
    Effect.map(({ problems }) =>
      problems.map(({ file, message, details }) => ({
        file,
        message,
        path: details?.[0]?.path,
      })),
    ),
  );

it.effect("keeps each project's labels as label entities named project/label", () =>
  Effect.gen(function* () {
    const loaded = yield* instance({
      alpha: "[{ name: bug, color: D73A4A }, { name: area/ui }]",
      beta: "[{ name: bug, color: A2EEEF, description: Something is broken }]",
    });
    const entities = configurationEntities(loaded);
    expect(entities.filter(({ key }) => key.kind === "label")).toEqual([
      labelEntity("alpha/bug", { name: "bug", color: "D73A4A" }),
      labelEntity("alpha/area/ui", { name: "area/ui" }),
      labelEntity("beta/bug", {
        name: "bug",
        color: "A2EEEF",
        description: "Something is broken",
      }),
    ]);
    for (const { value } of entities.filter(({ key }) => key.kind === "project"))
      expect(value).not.toHaveProperty("labels");

    const validated = yield* validateConfiguration(parser, entities);
    expect(configurationDiff(entities, configurationEntities(validated))).toEqual([]);
    expect(
      validated.config.projects.map(({ id, labels }) => [id, labels.map(({ name }) => name)]),
    ).toEqual([
      ["alpha", ["bug", "area/ui"]],
      ["beta", ["bug"]],
    ]);
  }),
);

it.effect("names the label entity or the project in each label problem", () =>
  Effect.gen(function* () {
    const loaded = yield* instance({ alpha: "[{ name: bug }]", beta: "[]" });
    const entities = configurationEntities(loaded);
    const withLabel = (identifier: string, value: Schema.Json) =>
      problemsOf([...entities, labelEntity(identifier, value)]);
    const unknownProject = yield* withLabel("gamma/bug", { name: "bug" });
    expect(unknownProject).toEqual([
      {
        file: "label:gamma/bug",
        message: LABEL_WITHOUT_PROJECT_MESSAGE,
        path: undefined,
      },
    ]);
    const withoutProject = yield* withLabel("bug", { name: "bug" });
    expect(withoutProject).toEqual([
      {
        file: "label:bug",
        message: LABEL_WITHOUT_PROJECT_MESSAGE,
        path: undefined,
      },
    ]);
    const otherName = yield* withLabel("beta/bug", { name: "defect" });
    expect(otherName).toEqual([
      {
        file: "label:beta/bug",
        message: "Entity identifier does not match its name",
        path: undefined,
      },
    ]);
    const color = yield* withLabel("beta/bug", {
      name: "bug",
      color: "#D73A4A",
    });
    expect(color).toEqual([
      {
        file: "label:beta/bug",
        message: expect.stringContaining("six-digit hex GitHub label color"),
        path: ["color"],
      },
    ]);
    const duplicate = yield* withLabel("alpha/Bug", { name: "Bug" });
    expect(duplicate).toEqual([
      {
        file: "project:alpha",
        message: expect.stringContaining("unique GitHub label names"),
        path: ["labels"],
      },
    ]);
    const inProject = yield* problemsOf(
      entities.map((entity) =>
        entity.key.key === "project:beta"
          ? ConfigurationEntity.make({
              key: entity.key,
              value: {
                id: "beta",
                name: "Beta",
                repositories: ["acme/two"],
                labels: [],
              },
            })
          : entity,
      ),
    );
    expect(inProject).toEqual([
      {
        file: "project:beta",
        message:
          "A project entity has no labels. Write each label as a label entity named project/label",
        path: undefined,
      },
    ]);
  }),
);

it.effect("creates a project's labels in its repositories and none in a repository alone", () =>
  Effect.gen(function* () {
    const { config } = yield* instance({
      alpha: "[{ name: bug, color: D73A4A }]",
      beta: "[{ name: bug, color: A2EEEF }, { name: triaged }]",
    });
    const labels = (repository: string) =>
      labelsForRepository(config, RepositoryName.make(repository)).map(
        ({ name, color }) => `${name}:${Option.getOrElse(color, () => "")}`,
      );
    // Alpha's lanes use `ready`, which no project declares.
    expect(labels("acme/one")).toEqual(["bug:D73A4A", "ready:"]);
    expect(labels("acme/two")).toEqual(["bug:A2EEEF", "triaged:"]);
    expect(labels("acme/alone")).toEqual([]);
  }),
);

it.effect("warns about a label that the loop's own project doesn't declare", () =>
  Effect.gen(function* () {
    const { warnings } = yield* instance({
      alpha: "[{ name: Ready }]",
      beta: "[{ name: bug }]",
    });
    expect(
      warnings.map((warning) => [
        warning._tag,
        "loop" in warning ? warning.loop : warning.repository,
        warning.label,
      ]),
    ).toEqual([
      ["UndeclaredTriggerLabelWarning", "alpha/fix", "bug"],
      ["UndeclaredTriggerLabelWarning", "beta/triage", "Ready"],
    ]);
  }),
);

it.effect("refuses a save of a label without a project, and skips one in stored history", () =>
  Effect.gen(function* () {
    const loaded = yield* instance({ alpha: "[]", beta: "[]" });
    const first = yield* commit(
      parser,
      Configuration.empty,
      zero,
      configurationDiff([], configurationEntities(loaded)),
      metadata,
    );
    const change = added("bug", { name: "bug" });
    const refused = yield* commit(
      parser,
      first.configuration,
      first.configuration.number,
      [change],
      metadata,
    ).pipe(Effect.flip);
    assert(refused._tag === "ConfigurationInvalid", refused._tag);
    expect(refused.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      { file: "label:bug", message: LABEL_WITHOUT_PROJECT_MESSAGE },
    ]);

    // A label whose name starts with a project is named project/project/label.
    const misnamed = yield* commit(
      parser,
      first.configuration,
      first.configuration.number,
      [added("alpha/x", { name: "alpha/x" })],
      metadata,
    ).pipe(Effect.flip);
    assert(misnamed._tag === "ConfigurationInvalid", misnamed._tag);
    expect(misnamed.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      { file: "label:alpha/x", message: "Entity identifier does not match its name" },
    ]);
    const named = yield* commit(
      parser,
      first.configuration,
      first.configuration.number,
      [added("alpha/alpha/x", { name: "alpha/x" })],
      metadata,
    );
    expect(named.revision.changes.map(({ key }) => key.key)).toEqual(["label:alpha/alpha/x"]);

    // Stored history: an instance label is skipped, and one that a project's label replaced
    // under the same identifier counts as absent before.
    const replayed = yield* replay(
      parser,
      first.configuration,
      first.configuration.number,
      [
        change,
        added("alpha/bug", { name: "bug" }),
        ConfigurationChange.make({
          key: labelKey("alpha/x"),
          before: Option.some({ name: "alpha/x" }),
          after: Option.some({ name: "x" }),
        }),
      ],
      metadata,
    );
    expect(replayed.revision.changes.map(({ key }) => key.key)).toEqual([
      "label:alpha/bug",
      "label:alpha/x",
    ]);
  }),
);

it.effect("removes a project's labels with the project", () =>
  Effect.gen(function* () {
    const loaded = yield* instance({
      alpha: "[{ name: bug }]",
      beta: "[{ name: bug }, { name: done }]",
    });
    const entities = configurationEntities(loaded);
    const first = yield* commit(
      parser,
      Configuration.empty,
      zero,
      configurationDiff([], entities),
      metadata,
    );
    const removed = (key: string) => {
      const entity = entities.find((entry) => entry.key.key === key);
      assert(entity !== undefined, key);
      return ConfigurationChange.make({
        key: entity.key,
        before: Option.some(entity.value),
        after: Option.none(),
      });
    };
    const { revision, configuration } = yield* commit(
      parser,
      first.configuration,
      first.configuration.number,
      [removed("loop:beta/triage"), removed("project:beta")],
      metadata,
    );
    expect(revision.changes.map(({ key }) => key.key).sort()).toEqual([
      "label:beta/bug",
      "label:beta/done",
      "loop:beta/triage",
      "project:beta",
    ]);
    assert(Option.isSome(configuration.instance));
    expect(
      configurationEntities(configuration.instance.value)
        .filter(({ key }) => key.kind === "label")
        .map(({ key }) => key.identifier),
    ).toEqual(["alpha/bug"]);
  }),
);

const EntityRow = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const RevisionRow = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);

/**
 * A SQLite store that an earlier version wrote: revision 1 is `stored`, and revision 2 added
 * `labels` for the whole instance. `open` builds the store again, which upgrades it.
 */
const earlierStore = (stored: LoadedInstance, labels: ReadonlyArray<Schema.JsonObject>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
    });
    const sqlite = SqliteClient.layer({
      filename: `${directory}/configuration.sqlite`,
    });
    const open = Effect.map(
      Layer.build(
        sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provide(sqlite)),
      ),
      (services) => Context.get(services, ConfigurationStore),
    );
    const store = yield* open;
    yield* store.commit({
      expected: zero,
      changes: configurationDiff([], configurationEntities(stored)),
      ...metadata,
    });
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const changes = labels.map((value) => added(String(value.name), value));
    const revision = yield* Schema.encodeEffect(RevisionRow)(
      ConfigurationRevision.make({
        ...metadata,
        number: ConfigurationRevisionNumber.make(2),
        changes,
      }),
    );
    yield* sql`INSERT INTO usine_configuration_revisions (number, value) VALUES (2, ${revision})`;
    for (const [index, { key, after }] of changes.entries()) {
      const value = yield* Schema.encodeEffect(EntityRow)(
        ConfigurationEntity.make({ key, value: Option.getOrThrow(after) }),
      );
      yield* sql`INSERT INTO usine_configuration_entities (key, position, value) VALUES (${key.key}, ${100 + index}, ${value})`;
    }
    const keys = Effect.map(
      sql<{
        readonly key: string;
      }>`SELECT key FROM usine_configuration_entities WHERE key LIKE 'label:%' ORDER BY position`,
      (rows) => rows.map(({ key }) => key),
    );
    return { open, keys, sql };
  });

/**
 * Writes `fields` into the stored loop `identifier`. Include a value that the current rules
 * reject, such as `outcomeLabels`, so that the store quarantines the loop.
 */
const quarantineLoop = (sql: SqlClient.SqlClient, identifier: string, fields: Schema.JsonObject) =>
  Effect.gen(function* () {
    const LoopRow = Schema.fromJsonString(
      Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
    );
    const key = `loop:${identifier}`;
    const rows = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities WHERE key = ${key}`;
    const row = yield* Schema.decodeUnknownEffect(LoopRow)(rows[0]?.value);
    const value = yield* Schema.encodeEffect(LoopRow)({
      ...row,
      value: { ...row.value, ...fields },
    });
    yield* sql`UPDATE usine_configuration_entities SET value = ${value} WHERE key = ${key}`;
  });

it.live("moves the labels of an earlier version into the projects that use them", () =>
  Effect.gen(function* () {
    const stored = yield* instance({ alpha: "[]", beta: "[]" });
    const { open, keys } = yield* earlierStore(stored, [
      // Only alpha's loop uses it.
      { name: "bug", color: "D73A4A" },
      // Alpha's lanes and the condition of beta's loop use it, in another case.
      { name: "READY", description: "Ready for an agent" },
      // No project uses it.
      { name: "wontfix" },
    ]);
    const store = yield* open;

    const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(3));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.actor).toEqual(Option.none());
    expect(upgrade.value.message).toEqual(
      Option.some(
        "Moved each declared label into the projects that use it, or into every project when none does",
      ),
    );
    expect(
      upgrade.value.changes.map(({ key, after }) => [key.key, Option.getOrNull(after)]),
    ).toEqual([
      ["label:bug", null],
      ["label:READY", null],
      ["label:wontfix", null],
      ["label:alpha/bug", { name: "bug", color: "D73A4A" }],
      ["label:alpha/READY", { name: "READY", description: "Ready for an agent" }],
      ["label:beta/READY", { name: "READY", description: "Ready for an agent" }],
      ["label:alpha/wontfix", { name: "wontfix" }],
      ["label:beta/wontfix", { name: "wontfix" }],
    ]);
    const moved = yield* keys;
    expect(moved).toEqual([
      "label:alpha/bug",
      "label:alpha/READY",
      "label:beta/READY",
      "label:alpha/wontfix",
      "label:beta/wontfix",
    ]);

    const current = yield* store.read;
    expect(current.number).toBe(3);
    assert(Option.isSome(current.instance));
    const { config, warnings } = current.instance.value;
    expect(config.projects.map(({ id, labels }) => [id, labels.map(({ name }) => name)])).toEqual([
      ["alpha", ["bug", "READY", "wontfix"]],
      ["beta", ["READY", "wontfix"]],
    ]);
    expect(warnings).toEqual([]);

    // Opening the upgraded store again writes nothing.
    const reopened = yield* open;
    const unchanged = yield* reopened.read;
    expect(unchanged.number).toBe(3);

    // A revert works over the history that still holds the labels without a project.
    const edited = yield* store.commit({
      expected: current.number,
      changes: [
        ConfigurationChange.make({
          key: labelKey("beta/wontfix"),
          before: Option.some({ name: "wontfix" }),
          after: Option.some({ name: "wontfix", color: "FFFFFF" }),
        }),
      ],
      ...metadata,
    });
    const head = yield* store.read;
    const history = yield* store.list(Option.none());
    const changes = yield* revertConfiguration(edited, history, head);
    const reverted = yield* store.commit({
      expected: head.number,
      changes,
      ...metadata,
    });
    expect(reverted.changes.map(({ key, after }) => [key.key, Option.getOrNull(after)])).toEqual([
      ["label:beta/wontfix", { name: "wontfix" }],
    ]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("keeps the label that a project declares over the one of an earlier version", () =>
  Effect.gen(function* () {
    const stored = yield* instance({
      alpha: "[{ name: Bug, color: A2EEEF }]",
      beta: "[]",
    });
    const { open, keys } = yield* earlierStore(stored, [{ name: "bug", color: "D73A4A" }]);
    const store = yield* open;
    const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(3));
    assert(Option.isSome(upgrade));
    // No lane or loop uses `bug` undeclared, so it goes to every project that lacks the name.
    expect(upgrade.value.changes.map(({ key }) => key.key)).toEqual([
      "label:bug",
      "label:beta/bug",
    ]);
    const kept = yield* keys;
    expect(kept).toEqual(["label:alpha/Bug", "label:beta/bug"]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

for (const names of [
  ["x", "alpha/x"],
  ["alpha/x", "x"],
])
  it.live(`moves a label whose copy takes the identifier of ${names.join(", then ")}`, () =>
    Effect.gen(function* () {
      const stored = yield* instance({ alpha: "[]", beta: "[]" });
      const { open, keys } = yield* earlierStore(
        stored,
        names.map((name) => ({ name })),
      );
      const store = yield* open;
      const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(3));
      assert(Option.isSome(upgrade));
      // Each entity changes once: `label:alpha/x` goes from the instance label named `alpha/x`
      // to project alpha's copy of `x`. No two copies share an identifier.
      expect(
        upgrade.value.changes
          .map(({ key, before, after }) => [
            key.key,
            Option.getOrNull(before),
            Option.getOrNull(after),
          ])
          .sort(([left], [right]) => String(left).localeCompare(String(right))),
      ).toEqual([
        ["label:alpha/alpha/x", null, { name: "alpha/x" }],
        ["label:alpha/x", { name: "alpha/x" }, { name: "x" }],
        ["label:beta/alpha/x", null, { name: "alpha/x" }],
        ["label:beta/x", null, { name: "x" }],
        ["label:x", { name: "x" }, null],
      ]);
      const moved = yield* keys;
      expect([...moved].sort()).toEqual([
        "label:alpha/alpha/x",
        "label:alpha/x",
        "label:beta/alpha/x",
        "label:beta/x",
      ]);
      const current = yield* store.read;
      assert(Option.isSome(current.instance));
      expect(
        current.instance.value.config.projects.map(({ id, labels }) => [
          id,
          labels.map(({ name }) => name).sort(),
        ]),
      ).toEqual([
        ["alpha", ["alpha/x", "x"]],
        ["beta", ["alpha/x", "x"]],
      ]);

      // The store opens again, and a revert works over the upgrade.
      const reopened = yield* open;
      const edited = yield* reopened.commit({
        expected: current.number,
        changes: [
          ConfigurationChange.make({
            key: labelKey("alpha/x"),
            before: Option.some({ name: "x" }),
            after: Option.some({ name: "x", color: "FFFFFF" }),
          }),
        ],
        ...metadata,
      });
      const head = yield* reopened.read;
      const history = yield* reopened.list(Option.none());
      const changes = yield* revertConfiguration(edited, history, head);
      const reverted = yield* reopened.commit({ expected: head.number, changes, ...metadata });
      expect(reverted.changes.map(({ key }) => key.key)).toEqual(["label:alpha/x"]);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
  );

it.live.each([
  { reason: "outcome labels", fields: { outcomeLabels: ["shipped"] } },
  { reason: "an unknown agent", fields: { agent: "ghost" } },
])(
  "adds the project of a loop quarantined for $reason to a used label, and narrows no unused one",
  ({ fields }) =>
    Effect.gen(function* () {
      const stored = yield* instance({ alpha: "[]", beta: "[]" });
      // Alpha's loop triggers on `bug`. No lane or valid loop uses the other labels, and the stored
      // JSON of every loop has the keys and values `issue`, `ci`, `on`, and `run`.
      const { open, keys, sql } = yield* earlierStore(
        stored,
        ["bug", "Shipped", "issue", "ci", "on", "run", "Triage", "x"].map((name) => ({ name })),
      );
      // The current rules reject beta's stored loop, so the store quarantines it, and the
      // undeclared-label warnings don't include the labels that it uses.
      yield* quarantineLoop(sql, "beta/triage", {
        ...fields,
        trigger: { on: "github.issue", if: "item.labels.nodes.exists(l, l.name == 'bug')" },
      });

      const store = yield* open;
      const moved = yield* keys;
      // `bug` is also in beta, whose quarantined loop compares a label with it. A label that no
      // validated lane or loop uses is in every project, whatever the quarantined loop holds.
      expect([...moved].sort()).toEqual(
        [
          "label:alpha/bug",
          "label:beta/bug",
          ...["Shipped", "issue", "ci", "on", "run", "Triage", "x"].flatMap((name) => [
            `label:alpha/${name}`,
            `label:beta/${name}`,
          ]),
        ].sort(),
      );
      const current = yield* store.read;
      assert(Option.isSome(current.instance));
      expect(current.instance.value.quarantinedLoops).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

/** A version 1 configuration: two repositories with lanes, and a loop on `selector`. */
const versionOne = (selector: string) =>
  Effect.gen(function* () {
    const config = yield* parser.parseUsineYaml(
      InstancePath.make("usine.yaml"),
      "version: 1\nrepos:\n  - name: acme/one\n    tags: [app]\n    lanes:\n      - name: Ready\n        sources: [{ label: ready }]\n  - name: acme/two\n    tags: [docs]\n",
    );
    const agent = yield* parser.parseAgentFile(
      InstancePath.make("agents/developer.md"),
      "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nImplement the issue.\n",
    );
    const loop = yield* parser.parseLoopFile(
      InstancePath.make("loops/fix.md"),
      `---\ntrigger: { on: github.issue, label: bug }\nagent: developer\nselector: ${selector}\n---\nFix it.\n`,
    );
    const warnings = yield* parser.configWarnings(config, [loop]);
    return LoadedInstance.make({
      config,
      agents: [agent],
      loops: [loop],
      warnings,
      invalidAgents: [],
      quarantinedLoops: [],
    });
  });

it.live("moves the labels of a version 1 store in the commit that converts it to projects", () =>
  Effect.gen(function* () {
    const stored = yield* versionOne("{ repos: [acme/two] }");
    const { open, keys } = yield* earlierStore(stored, [
      { name: "ready", color: "0E8A16" },
      { name: "bug" },
      { name: "wontfix" },
    ]);
    const store = yield* open;
    // The store opens with the labels in place and out of the snapshot, and writes nothing.
    const opened = yield* store.read;
    expect(opened.number).toBe(2);
    assert(Option.isSome(opened.instance));
    expect(opened.instance.value.config.version).toBe(1);
    const kept = yield* keys;
    expect(kept).toEqual(["label:ready", "label:bug", "label:wontfix"]);

    // The server converts the repositories to projects in one commit, which moves the labels.
    const migrated = yield* Effect.fromResult(migrateProjects(opened.instance.value));
    const revision = yield* store.commit({
      expected: opened.number,
      changes: [
        ...configurationDiff(
          configurationEntities(opened.instance.value),
          configurationEntities(migrated),
        ),
        // The rule's plugin isn't loaded, so the store quarantines it in the same commit.
        addedEntity("plugin", "pager", { package: "usine-plugin-pager" }),
        addedEntity("rule", "page", {
          name: "page",
          scope: { _tag: "Instance" },
          trigger: { on: "pager.ping", if: "true" },
          instruction: "Answer the page.",
        }),
      ],
      actor: metadata.actor,
      message: Option.some("Migrated repositories and loops to projects"),
    });
    expect(revision.changes.map(({ key }) => key.key)).toContain("rule:page");
    expect(revision.message).toEqual(
      Option.some(
        "Migrated repositories and loops to projects. Moved each declared label into the projects that use it, or into every project when none does",
      ),
    );
    expect(
      revision.changes.some(({ key, after }) => key.key === "label:ready" && Option.isNone(after)),
    ).toBe(true);
    // The lanes of acme/one use `ready`, the loop on acme/two uses `bug`, and nothing uses
    // `wontfix`.
    const moved = yield* keys;
    expect([...moved].sort()).toEqual([
      "label:acme-one/ready",
      "label:acme-one/wontfix",
      "label:acme-two/bug",
      "label:acme-two/wontfix",
    ]);
    const current = yield* store.read;
    expect(current.number).toBe(3);
    assert(Option.isSome(current.instance));
    const { config, loops, quarantinedRules, warnings } = current.instance.value;
    expect(quarantinedRules.map(({ entity }) => entity.key.key)).toEqual(["rule:page"]);
    expect(config.version).toBe(2);
    expect(
      config.projects.map(({ id, labels }) => [id, labels.map(({ name }) => name).sort()]),
    ).toEqual([
      ["acme-one", ["ready", "wontfix"]],
      ["acme-two", ["bug", "wontfix"]],
    ]);
    expect(loops.map(({ name }) => name)).toEqual(["acme-two/fix"]);
    expect(warnings).toEqual([]);
    const history = yield* store.list(Option.none());
    let replayed = Configuration.empty;
    for (const entry of history)
      replayed = (yield* replay(parser, replayed, replayed.number, entry.changes, entry))
        .configuration;
    expect(replayed.number).toBe(3);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("counts a quarantined loop when the conversion of a version 1 store moves its labels", () =>
  Effect.gen(function* () {
    const stored = yield* versionOne("{ repos: [acme/two] }");
    const { open, keys, sql } = yield* earlierStore(stored, [{ name: "ready" }]);
    yield* quarantineLoop(sql, "fix", { outcomeLabels: ["ready"] });
    const store = yield* open;
    const opened = yield* store.read;
    assert(Option.isSome(opened.instance));
    const migrated = yield* Effect.fromResult(migrateProjects(opened.instance.value));
    yield* store.commit({
      expected: opened.number,
      changes: configurationDiff(
        configurationEntities(opened.instance.value),
        configurationEntities(migrated),
      ),
      actor: metadata.actor,
      message: metadata.message,
    });
    // Only the lanes of acme/one use `ready`. The quarantined loop names no project, so its label
    // is also in acme-two.
    const moved = yield* keys;
    expect([...moved].sort()).toEqual(["label:acme-one/ready", "label:acme-two/ready"]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("keeps the labels and says why when the store can't move them", () =>
  Effect.gen(function* () {
    const stored = yield* instance({ alpha: "[]", beta: "[]" });
    const { open, keys, sql } = yield* earlierStore(stored, [{ name: "ready" }]);
    // The stored agent has another name than its entity.
    yield* sql`UPDATE usine_configuration_entities SET value = replace(value, '"name":"developer"', '"name":"ghost"') WHERE key = 'agent:developer'`;
    const store = yield* open;
    const left = yield* keys;
    expect(left).toEqual(["label:ready"]);
    const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(3));
    expect(upgrade).toEqual(Option.none());
    const failure = yield* store.read.pipe(Effect.flip);
    assert(failure._tag === "ConfigurationStoreError", failure._tag);
    assert(Schema.is(ConfigurationInvalid)(failure.cause));
    expect(failure.cause.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      { file: "label:ready", message: UNMOVED_LABEL_MESSAGE },
      { file: "agent:developer", message: "Entity identifier does not match its name" },
    ]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("removes the labels of an earlier version from an instance without projects", () =>
  Effect.gen(function* () {
    const config = yield* parser.parseUsineYaml(
      InstancePath.make("usine.yaml"),
      "version: 2\nrepos: [{ name: acme/one }]\n",
    );
    const laneWarnings = yield* parser.configWarnings(config, []);
    const stored = LoadedInstance.make({
      config,
      agents: [],
      loops: [],
      warnings: laneWarnings,
      invalidAgents: [],
      quarantinedLoops: [],
    });
    const { open, keys } = yield* earlierStore(stored, [{ name: "ready" }, { name: "bug" }]);
    const store = yield* open;
    const upgrade = yield* store.revision(ConfigurationRevisionNumber.make(3));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.actor).toEqual(Option.none());
    expect(upgrade.value.message).toEqual(
      Option.some(
        "Removed the declared labels: a label belongs to a project, and this instance has none",
      ),
    );
    expect(
      upgrade.value.changes.map(({ key, after }) => [key.key, Option.getOrNull(after)]),
    ).toEqual([
      ["label:ready", null],
      ["label:bug", null],
    ]);
    const left = yield* keys;
    expect(left).toEqual([]);
    const current = yield* store.read;
    assert(Option.isSome(current.instance));
    expect(current.instance.value.config.repos.map(({ name }) => name)).toEqual(["acme/one"]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
