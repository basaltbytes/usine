import { NodeFileSystem, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  ConfigurationEntity,
  ConfigurationStore,
  configurationDiff,
  configurationEntities,
} from "@usine/config/configuration";
import { UsineConfig } from "@usine/config/factory";
import { InstanceFolder } from "@usine/config/instance-folder";
import { ConfigParser } from "@usine/config/parser";
import { sqliteConfigurationLayer } from "@usine/config/sqlite";
import { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { Console, Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { DatabaseSync } from "node:sqlite";
import { parse, stringify } from "yaml";
import { configCommand } from "../src/configuration/cli.ts";
import { parseConfigCommand } from "../src/configuration/command.ts";
import { failureMessage } from "../src/failure-message.ts";
import { celWithStreams } from "./streams.ts";
import { directoryFixture } from "./support/configuration.ts";
import { type Editor, editorLayer } from "./support/editor.ts";

const run = (directory: string, args: ReadonlyArray<string>, edit?: Editor) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logs: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ message }) => {
      logs.push(message);
    });
    const exit = yield* parseConfigCommand(args).pipe(
      Effect.flatMap((command) => configCommand(InstanceDirectory.make(directory), command)),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (line) => lines.push(String(line)),
      }),
      Effect.provide([editorLayer(edit), Logger.layer([logger])]),
      Effect.provide(NodeServices.layer),
      Effect.exit,
    );
    return { exit, lines, logs };
  });

const output = (directory: string, args: ReadonlyArray<string>, edit?: Editor) =>
  Effect.gen(function* () {
    const { exit, lines } = yield* run(directory, args, edit);
    yield* exit;
    return lines;
  });

const openDatabase = (directory: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(`${directory}/.usine/runtime.sqlite`)),
    (database) => Effect.sync(() => database.close()),
  );

const revisionCount = (database: DatabaseSync) =>
  database.prepare("SELECT count(*) AS count FROM usine_configuration_revisions").get()?.count;

it.effect("names usine as the author of an automatic upgrade in config log", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    yield* output(directory, ["log"]);
    yield* Effect.scoped(
      Effect.map(openDatabase(directory), (database) =>
        database.exec(
          "UPDATE usine_configuration_entities SET value = json_set(value, '$.value.coordinator', 'session') WHERE key = 'agent:developer'",
        ),
      ),
    );
    const lines = yield* output(directory, ["log"]);
    expect(lines.map((line) => line.split("\t").slice(0, 2)).sort()).toEqual([
      ["1", "local admin"],
      ["2", "usine"],
    ]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("imports the instance folder as the first revision on config log", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const history = yield* output(directory, ["log"]);
    expect(history).toEqual([
      expect.stringMatching(/^1\tlocal admin\t.+\tImported from the instance folder$/u),
    ]);
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("exports the stored configuration after the source files are removed", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    yield* output(directory, ["log"]);
    yield* fs.remove(`${directory}/usine.yaml`);
    yield* fs.remove(`${directory}/agents`, { recursive: true });
    yield* fs.remove(`${directory}/loops`, { recursive: true });

    const exported = `${directory}/exported`;
    yield* output(directory, ["export", exported]);
    const agent = yield* fs.readFileString(`${exported}/agents/developer.md`);
    expect(agent).toContain("harness: codex");
    const reimported = yield* output(directory, ["import", exported]);
    expect(reimported).toEqual(["No configuration changes."]);
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

const changeHarness =
  (fs: FileSystem.FileSystem): Editor =>
  (file) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, text.replace("harness: codex", "harness: claude"));
      return 0;
    });

it.effect("records an edited harness in the agent's revision history", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const lines = yield* output(directory, ["edit", "agent", "developer"], changeHarness(fs));
    expect(lines).toEqual(["Revision 2: 1 change(s).", "Changed agent developer"]);
    const database = yield* openDatabase(directory);
    expect(
      database
        .prepare(
          "SELECT json_extract(value, '$.value.harness') AS harness FROM usine_configuration_entities WHERE key = 'agent:developer'",
        )
        .get()?.harness,
    ).toBe("claude");
    const history = yield* output(directory, ["log", "agent", "developer"]);
    expect(history).toContainEqual(expect.stringMatching(/^2\tlocal admin\t/u));
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("leaves the revision unchanged when the editor exits with an error", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const { exit } = yield* run(directory, ["edit", "agent", "developer"], () => Effect.succeed(7));
    const error = yield* Effect.flip(exit);
    expect(error).toMatchObject({
      _tag: "ConfigCommandError",
      message: "Editor exited with status 7; no revision was written.",
    });
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("reports both invalid files and refuses the entire import", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    yield* output(directory, ["log"]);
    yield* fs.writeFileString(`${directory}/agents/developer.md`, "invalid");
    yield* fs.writeFileString(`${directory}/loops/implement.md`, "invalid");

    const { exit } = yield* run(directory, ["import", directory]);
    const error = yield* Effect.flip(exit);
    expect(error._tag).toBe("ConfigurationInvalid");
    const message = failureMessage(error);
    expect(message).toContain("agents/developer.md");
    expect(message).toContain("loops/implement.md");
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("refuses a stale agent edit when an import commits while the editor is open", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const { exit } = yield* run(directory, ["edit", "agent", "developer"], (file) =>
      Effect.gen(function* () {
        const yaml = `${directory}/usine.yaml`;
        yield* fs.writeFileString(
          yaml,
          `${yield* fs.readFileString(yaml)}settings:\n  ci_poll_interval: 45\n`,
        );
        yield* output(directory, ["import", directory, "--message", "Concurrent import"]).pipe(
          Effect.orDie,
        );
        return yield* changeHarness(fs)(file);
      }),
    );
    const error = yield* Effect.flip(exit);
    expect(error).toMatchObject({ _tag: "StaleRevision", expected: 1, actual: 2 });
    expect(failureMessage(error)).toContain("Configuration changed from revision 1 to 2");
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(2);
    const history = yield* output(directory, ["log", "settings", "instance"]);
    expect(history).toContainEqual(expect.stringContaining("Concurrent import"));
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("omits legacy coordinator and parent keys when exporting imported files", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const agent = `${directory}/agents/developer.md`;
    const original = yield* fs.readFileString(agent);
    yield* fs.writeFileString(
      agent,
      original.replace(
        "options: { effort: high }",
        "options: { effort: high }\ncoordinator: session\nparent_model: unknown/x\nparent_effort: low",
      ),
    );
    const settings = `${directory}/usine.yaml`;
    yield* fs.writeFileString(
      settings,
      `${yield* fs.readFileString(settings)}settings:\n  coordinator: session\n  parent_model: unknown/x\n`,
    );
    const imported = yield* output(directory, ["import", directory]);
    expect(imported).toEqual(["Revision 1: 6 change(s)."]);
    const exported = `${directory}/exported`;
    yield* output(directory, ["export", exported]);
    for (const file of ["usine.yaml", "agents/developer.md"]) {
      const text = yield* fs.readFileString(`${exported}/${file}`);
      expect(text).not.toMatch(/coordinator|parent_/u);
    }
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("round-trips every project entity and the loop defaults without a new revision", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${directory}/usine.yaml`,
      "version: 2\noperator: operator\nrepos: [{ name: acme/project }]\nprojects:\n  - id: acme-project\n    name: acme/project\n    repositories: [acme/project]\n    labels: [{ name: ready }]\n",
    );
    yield* fs.makeDirectory(`${directory}/projects/acme-project`, { recursive: true });
    yield* fs.rename(`${directory}/loops`, `${directory}/projects/acme-project/loops`);
    const exported = `${directory}/exported`;
    yield* output(directory, ["export", exported]);
    const database = yield* openDatabase(directory);
    const stored = database
      .prepare("SELECT value FROM usine_configuration_entities")
      .all()
      .map(
        (row) =>
          // @effect-diagnostics-next-line schemaSync:off -- SQLite maps decoded rows synchronously.
          Schema.decodeUnknownSync(
            Schema.Struct({
              value: ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString),
            }),
          )(row).value,
      );
    expect(new Set(stored.map(({ key }) => key.kind))).toEqual(
      new Set(["settings", "worker", "repository", "project", "label", "loop", "agent"]),
    );
    expect(stored.find(({ key }) => key.kind === "loop")?.value).toMatchObject({
      maxCycles: 3,
      permissions: "write",
    });
    const reimported = yield* output(directory, ["import", exported]);
    expect(reimported).toEqual(["No configuration changes."]);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("records only worker additions and removals and omits them from the loop log", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const exported = `${directory}/exported`;
    yield* output(directory, ["export", exported]);
    const yaml = `${exported}/usine.yaml`;
    const original = yield* fs.readFileString(yaml);
    const decoded = yield* Schema.decodeUnknownEffect(UsineConfig)(parse(original));
    const config = yield* Schema.encodeEffect(UsineConfig)(decoded);
    yield* fs.writeFileString(
      yaml,
      stringify({
        ...config,
        workers: [...(config.workers ?? []), { name: "extra", kind: "local" }],
      }),
    );
    const added = yield* output(directory, ["import", exported]);
    expect(added).toEqual(["Revision 2: 1 change(s).", "Added worker extra"]);
    yield* fs.writeFileString(yaml, original);
    const removed = yield* output(directory, ["import", exported]);
    expect(removed).toEqual(["Revision 3: 1 change(s).", "Removed worker extra"]);
    const history = yield* output(directory, ["log", "loop", "implement"]);
    expect(history).toEqual([expect.stringMatching(/^1\tlocal admin\t/u)]);
    const database = yield* openDatabase(directory);
    expect(revisionCount(database)).toBe(3);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

const newLoop = Effect.gen(function* () {
  const directory = yield* directoryFixture;
  yield* output(directory, ["log"]);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copyFile(`${directory}/loops/implement.md`, `${directory}/loops/review.md`);
  const database = yield* openDatabase(directory);
  return { directory, database };
});

it.effect("rolls back the imported loop and revision when the pause insert fails", () =>
  Effect.gen(function* () {
    const { directory, database } = yield* newLoop;
    database.exec(
      "CREATE TRIGGER refuse_loop_pause BEFORE INSERT ON usine_loop_runtime BEGIN SELECT RAISE(ABORT, 'pause unavailable'); END",
    );
    const { exit } = yield* run(directory, ["import", directory]);
    const error = yield* Effect.flip(exit);
    expect(error._tag).toBe("ConfigurationStoreError");
    expect(failureMessage(error)).toContain("could not pause created loop");
    expect(revisionCount(database)).toBe(1);
    expect(
      database
        .prepare(
          "SELECT * FROM usine_configuration_entities WHERE key = 'loop:acme-project/review'",
        )
        .all(),
    ).toEqual([]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("pauses only newly imported loops and keeps resumed loops running on reimport", () =>
  Effect.gen(function* () {
    const { directory, database } = yield* newLoop;
    expect(database.prepare("SELECT * FROM usine_loop_runtime").all()).toEqual([]);
    yield* output(directory, ["import", directory]);
    expect(database.prepare("SELECT * FROM usine_loop_runtime").all()).toEqual([
      { loop_name: "acme-project/review", paused: 1 },
    ]);
    database
      .prepare("UPDATE usine_loop_runtime SET paused = 0 WHERE loop_name = 'acme-project/review'")
      .run();
    yield* output(directory, ["import", directory]);
    expect(
      database
        .prepare("SELECT paused FROM usine_loop_runtime WHERE loop_name = 'acme-project/review'")
        .get()?.paused,
    ).toBe(0);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

const quarantinedLoop = Effect.gen(function* () {
  const directory = yield* directoryFixture;
  yield* output(directory, ["import", directory]);
  const database = yield* openDatabase(directory);
  // An earlier version stored the loop with outcome labels, so the store quarantines it.
  database.exec(
    "UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('[\"review\"]')) WHERE key = 'loop:acme-project/implement'",
  );
  const storedLoop = () =>
    database
      .prepare(
        "SELECT json_extract(value, '$.value.outcomeLabels') AS labels FROM usine_configuration_entities WHERE key = 'loop:acme-project/implement'",
      )
      .all();
  return { directory, storedLoop };
});

it.effect("keeps a quarantined loop missing from the imported folder", () =>
  Effect.gen(function* () {
    const { directory, storedLoop } = yield* quarantinedLoop;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(`${directory}/loops/implement.md`);
    const lines = yield* output(directory, ["import", directory]);
    expect(lines).toEqual(["No configuration changes."]);
    expect(storedLoop()).toEqual([{ labels: '["review"]' }]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("opens the quarantined loop's stored text and saves the repaired loop", () =>
  Effect.gen(function* () {
    const { directory, storedLoop } = yield* quarantinedLoop;
    const fs = yield* FileSystem.FileSystem;
    const lines = yield* output(directory, ["edit", "loop", "acme-project/implement"], (file) =>
      Effect.gen(function* () {
        const text = yield* fs.readFileString(file);
        expect(text).toContain("outcome_labels:\n  - review\n");
        expect(text).toContain("Implement #{{ item.number }}.");
        yield* fs.writeFileString(file, text.replace("outcome_labels:\n  - review\n", ""));
        return 0;
      }),
    );
    expect(lines).toContain("Changed loop acme-project/implement");
    expect(storedLoop()).toEqual([{ labels: null }]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("replaces a quarantined loop when the import supplies a valid definition", () =>
  Effect.gen(function* () {
    const { directory, storedLoop } = yield* quarantinedLoop;
    const lines = yield* output(directory, ["import", directory]);
    expect(lines).toContain("Changed loop acme-project/implement");
    expect(storedLoop()).toEqual([{ labels: null }]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

// The import read only the quarantined loops: it logged nothing, and the repair failed.
it.effect("keeps a quarantined rule that an export leaves out, and repairs it from a folder", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const yaml = yield* fs.readFileString(`${directory}/usine.yaml`);
    const rule = {
      name: "ready",
      scope: { _tag: "Instance" },
      trigger: { on: "github.issue", if: "true" },
      instruction: "Answer the issue.",
    };
    yield* fs.writeFileString(`${directory}/usine.yaml`, `${yaml}rules: [${jsonKey(rule)}]\n`);
    yield* output(directory, ["import", directory]);
    const database = yield* openDatabase(directory);
    database.exec(
      "UPDATE usine_configuration_entities SET value = json_set(value, '$.value.trigger.on', 'BAD') WHERE key = 'rule:ready'",
    );
    const storedStream = () =>
      database
        .prepare(
          "SELECT json_extract(value, '$.value.trigger.on') AS stream FROM usine_configuration_entities WHERE key = 'rule:ready'",
        )
        .get()?.stream;

    const exported = `${directory}/exported`;
    yield* output(directory, ["export", exported]);
    const { exit, lines, logs } = yield* run(directory, ["import", exported]);
    yield* exit;
    expect(lines).toEqual(["No configuration changes."]);
    expect(logs).toContainEqual([
      "Kept a quarantined stored entity that the imported folder doesn't contain",
      { entity: "rule:ready" },
    ]);
    expect(storedStream()).toBe("BAD");

    const repaired = yield* output(directory, ["import", directory]);
    expect(repaired).toContain("Changed rule ready");
    expect(storedStream()).toBe("github.issue");
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

const legacyDatabase = (directory: string) =>
  Effect.gen(function* () {
    const root = InstanceDirectory.make(directory);
    const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
    const legacyStore = Layer.merge(sqliteConfigurationLayer, InstanceFolder.layer).pipe(
      Layer.provide(parser),
      Layer.provide(localSqliteLayer(root)),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const instance = yield* (yield* InstanceFolder).load(root);
      const store = yield* ConfigurationStore;
      const current = yield* store.read;
      yield* store.commit({
        expected: current.number,
        actor: instance.config.operator,
        message: Option.some("Part 1 configuration"),
        changes: configurationDiff([], configurationEntities(instance)),
      });
    }).pipe(Effect.provide(legacyStore), Effect.scoped);
    return yield* openDatabase(directory);
  });

it.effect("migrates two repositories with labels and paused loops in one revision", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const repositories = ["acme/one", "acme/two"];
    yield* fs.writeFileString(
      `${directory}/usine.yaml`,
      stringify({
        version: 1,
        operator: "operator",
        repos: repositories.map((name) => ({
          name,
          lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
        })),
      }),
    );
    const database = yield* legacyDatabase(directory);
    database
      .prepare("INSERT INTO usine_loop_runtime (loop_name, paused) VALUES ('implement', 1)")
      .run();
    // An earlier version stored labels for the whole instance, under their names.
    for (const [position, label] of [
      { name: "ready", color: "0e8a16" },
      { name: "wontfix" },
    ].entries())
      database
        .prepare("INSERT INTO usine_configuration_entities (key, position, value) VALUES (?, ?, ?)")
        .run(
          `label:${label.name}`,
          1000 + position,
          jsonKey({ key: { kind: "label", identifier: label.name }, value: label }),
        );
    const exported = `${directory}/exported`;
    const lines = yield* output(directory, ["export", exported]);
    expect(lines).toEqual([`Exported revision 2 to ${exported}.`]);
    const revisions = database
      .prepare("SELECT value FROM usine_configuration_revisions ORDER BY number")
      .all();
    expect(revisions).toHaveLength(2);
    expect(revisions[1]?.value).toContain(
      "Migrated repositories and loops to projects. Moved each declared label into the projects that use it",
    );
    expect(
      database
        .prepare("SELECT key FROM usine_configuration_entities WHERE key LIKE 'label:%'")
        .all()
        .map(({ key }) => key)
        .sort(),
    ).toEqual([
      "label:acme-one/ready",
      "label:acme-one/wontfix",
      "label:acme-two/ready",
      "label:acme-two/wontfix",
    ]);
    const yaml = yield* fs.readFileString(`${exported}/usine.yaml`);
    const config = yield* Schema.decodeUnknownEffect(UsineConfig)(parse(yaml));
    expect(config.version).toBe(2);
    expect(config.projects).toHaveLength(repositories.length);
    for (const project of config.projects) {
      expect(project.lanes[0]?.name).toBe("Ready");
      expect(project.labels.map(({ name }) => name)).toEqual(["ready", "wontfix"]);
      expect(
        database
          .prepare("SELECT paused FROM usine_loop_runtime WHERE loop_name = ?")
          .get(`${project.id}/implement`)?.paused,
      ).toBe(1);
      const loop = yield* fs.readFileString(
        `${exported}/projects/${project.id}/loops/implement.md`,
      );
      expect(loop).toContain("Implement #{{ item.number }}.");
    }
    const reimported = yield* output(directory, ["import", exported]);
    expect(reimported).toEqual(["No configuration changes."]);
    expect(revisionCount(database)).toBe(2);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("preserves authored loops and revisions when migration has an unmatched selector", () =>
  Effect.gen(function* () {
    const directory = yield* directoryFixture;
    const fs = yield* FileSystem.FileSystem;
    const repos = [
      { name: "acme/one", tags: ["app"] },
      { name: "acme/two", tags: ["other"] },
    ];
    yield* fs.writeFileString(`${directory}/usine.yaml`, stringify({ version: 1, repos }));
    const selector = "selector: { repos: [acme/one], tags: [other] }\n";
    for (const name of ["implement", "review"])
      yield* fs.writeFileString(
        `${directory}/loops/${name}.md`,
        `---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n${selector}---\nImplement.\n`,
      );
    const database = yield* legacyDatabase(directory);
    const entities = () =>
      database.prepare("SELECT * FROM usine_configuration_entities ORDER BY key").all();
    const before = entities();
    const { exit } = yield* run(directory, ["export", `${directory}/exported`]);
    const error = yield* Effect.flip(exit);
    expect(error._tag).toBe("ConfigurationInvalid");
    const message = failureMessage(error);
    for (const name of ["implement", "review"])
      expect(message).toContain(`Cannot migrate loop ${name}: selector`);
    expect(entities()).toEqual(before);
    expect(revisionCount(database)).toBe(1);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);
