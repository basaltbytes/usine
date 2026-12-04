import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, expect, it } from "@effect/vitest";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { makeExpressionEngine, MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { LABEL_WITHOUT_PROJECT_MESSAGE, replay } from "../src/configuration/commit.ts";
import { sqliteConfigurationLayer } from "../src/configuration/sqlite/store.ts";
import {
  commit,
  Configuration,
  ConfigurationChange,
  configurationDiff,
  configurationEntities,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  revertConfiguration,
  validateConfiguration,
} from "../src/configuration/store.ts";
import { InstancePath } from "../src/file.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { ConfigParser, makeConfigParser } from "../src/parser.ts";
import { labelsForRepository } from "../src/project/operations.ts";

const parser = makeConfigParser(makeExpressionEngine());
const parserLayer = ConfigParser.layer.pipe(Layer.provide(MarcbachmannCelLayer));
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
      "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement the issue.\n",
    );
    const fix = yield* parser.parseLoopFile(
      InstancePath.make("projects/alpha/loops/fix.md"),
      "---\ntrigger: { on: issue, label: bug }\nagent: developer\n---\nFix it.\n",
    );
    const triage = yield* parser.parseLoopFile(
      InstancePath.make("projects/beta/loops/triage.md"),
      "---\ntrigger:\n  on: issue\n  if: \"item.labels.nodes.exists(label, label.name == 'Ready')\"\nagent: developer\n---\nTriage it.\n",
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
const added = (identifier: string, value: Schema.Json) =>
  ConfigurationChange.make({
    key: labelKey(identifier),
    before: Option.none(),
    after: Option.some(value),
  });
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

    const replayed = yield* replay(
      parser,
      first.configuration,
      first.configuration.number,
      [change, added("alpha/bug", { name: "bug" })],
      metadata,
    );
    expect(replayed.revision.changes.map(({ key }) => key.key)).toEqual(["label:alpha/bug"]);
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
      Layer.build(sqliteConfigurationLayer.pipe(Layer.provide(parserLayer), Layer.provide(sqlite))),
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
    return { open, keys };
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
      ["label:alpha/bug", { name: "bug", color: "D73A4A" }],
      ["label:READY", null],
      ["label:alpha/READY", { name: "READY", description: "Ready for an agent" }],
      ["label:beta/READY", { name: "READY", description: "Ready for an agent" }],
      ["label:wontfix", null],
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

    // A revert replays the history that still holds the labels without a project.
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
    const changes = yield* revertConfiguration(parser, edited, history, head);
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

it.live("removes the labels of an earlier version from an instance without projects", () =>
  Effect.gen(function* () {
    const config = yield* parser.parseUsineYaml(
      InstancePath.make("usine.yaml"),
      "version: 1\nrepos:\n  - name: acme/one\n    lanes:\n      - name: Ready\n        sources: [{ label: ready }]\n",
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
