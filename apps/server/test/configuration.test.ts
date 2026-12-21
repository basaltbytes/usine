// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { Effect, Layer, Option, Schema, FileSystem } from "effect";
import { directoryFixture } from "./support/configuration.ts";
import { NodeServices, NodeFileSystem } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { InstanceFolder } from "@usine/config/instance-folder";
import { ConfigParser } from "@usine/config/parser";
import { sqliteConfigurationLayer } from "@usine/config/sqlite";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { UsineConfig } from "@usine/config/factory";
import {
  ConfigurationStore,
  configurationDiff,
  configurationEntities,
  ConfigurationEntity,
} from "@usine/config/configuration";

// The Node process boundary uses native process handles and synchronous subprocess operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "@effect/vitest";
import { parse, stringify } from "yaml";
import { celWithStreams } from "./streams.ts";

const cli = fileURLToPath(new URL("../dist/main.js", import.meta.url));

const run = (directory: string, args: ReadonlyArray<string>, editor = "") =>
  spawnSync(process.execPath, [cli, "config", ...args], {
    cwd: directory,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      EDITOR: editor,
    },
  });

it.live(
  "imports files that keep the removed coordinator and parent keys",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const fs = yield* FileSystem.FileSystem;
      const agent = join(directory, "agents/developer.md");
      const original = yield* fs.readFileString(agent);
      yield* fs.writeFileString(
        agent,
        original.replace(
          "effort: high",
          "effort: high\ncoordinator: session\nparent_model: unknown/x\nparent_effort: low",
        ),
      );
      const settings = join(directory, "usine.yaml");
      yield* fs.writeFileString(
        settings,
        `${yield* fs.readFileString(settings)}settings:\n  coordinator: session\n  parent_model: unknown/x\n`,
      );
      const accepted = run(directory, ["import", directory]);
      expect(accepted.status, accepted.stderr).toBe(0);
      expect(accepted.stdout).toContain("Revision 1:");
      const exported = join(directory, "exported");
      expect(run(directory, ["export", exported]).status).toBe(0);
      const files = [
        yield* fs.readFileString(join(exported, "usine.yaml")),
        yield* fs.readFileString(join(exported, "agents/developer.md")),
      ];
      expect(files.filter((text) => /coordinator|parent_/u.test(text))).toEqual([]);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 60_000 },
);

it.live(
  "round-trips all entity kinds and records only an added or removed worker",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const source = join(directory, "usine.yaml");
      {
        // A project declares the label, so the folder is the project form of the fixture.
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(
          source,
          "version: 2\noperator: operator\nrepos: [{ name: acme/project }]\nprojects:\n  - id: acme-project\n    name: acme/project\n    repositories: [acme/project]\n    labels: [{ name: ready }]\n",
        );
        yield* fileSystem.makeDirectory(join(directory, "projects/acme-project"), {
          recursive: true,
        });
        yield* fileSystem.rename(
          join(directory, "loops"),
          join(directory, "projects/acme-project/loops"),
        );
        yield* fileSystem.makeDirectory(join(directory, "loops"));
      }
      const exported = join(directory, "exported");
      const result = run(directory, ["export", exported]);
      expect(result.status, result.stderr).toBe(0);
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      try {
        const stored = database
          .prepare("SELECT value FROM usine_configuration_entities")
          .all()
          .map(
            (row) =>
              // The SQLite fixture mapper returns decoded rows synchronously.
              // @effect-diagnostics-next-line schemaSync:off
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
        const revisions = () =>
          database.prepare("SELECT value FROM usine_configuration_revisions ORDER BY number").all();
        const unchanged = run(directory, ["import", exported]);
        expect(unchanged.status, unchanged.stderr).toBe(0);
        expect(unchanged.stdout).toContain("No configuration changes.");
        expect(revisions()).toHaveLength(1);

        const yaml = join(exported, "usine.yaml");
        const original = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.readFileString(yaml),
        );
        const awaited2 = yield* Schema.decodeUnknownEffect(UsineConfig)(parse(original));
        const config = yield* Schema.encodeEffect(UsineConfig)(awaited2);
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            yaml,
            stringify({
              ...config,
              workers: [...(config.workers ?? []), { name: "extra", kind: "local" }],
            }),
          ),
        );
        for (const action of ["Added", "Removed"]) {
          const imported = run(directory, ["import", exported]);
          expect(imported.status, imported.stderr).toBe(0);
          expect(imported.stdout).toContain("1 change(s).");
          expect(imported.stdout).toContain(`${action} worker extra`);
          expect(imported.stdout).not.toContain("Changed");
          yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.writeFileString(yaml, original),
          );
        }
        expect(revisions()).toHaveLength(3);
        const history = run(directory, ["log", "loop", "implement"]);
        expect(history.status, history.stderr).toBe(0);
        expect(history.stdout).toContain("1\tlocal admin\t");
        expect(history.stdout).not.toMatch(/[23]\tlocal admin\t/);
        expect(run(directory, ["import", exported]).stdout).toContain("No configuration changes.");
        expect(revisions()).toHaveLength(3);
      } finally {
        database.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 60_000 },
);

it.live(
  "imports once, exports the configuration and edits an agent, and refuses invalid imports and stale edits",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const first = run(directory, ["log"]);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("1\tlocal admin\t");
      expect(first.stdout).toContain("Imported from the instance folder");
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      const count = () =>
        database.prepare("SELECT count(*) AS count FROM usine_configuration_revisions").get()
          ?.count;
      expect(count()).toBe(1);
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.remove(join(directory, "usine.yaml")),
      );
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.remove(join(directory, "agents"), { recursive: true }),
      );
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.remove(join(directory, "loops"), { recursive: true }),
      );
      const exported = join(directory, "exported");
      expect(run(directory, ["export", exported]).status).toBe(0);
      const actual1 = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.readFileString(join(exported, "agents/developer.md")),
      );
      expect(actual1).toContain("harness: codex");
      expect(run(directory, ["import", exported]).stdout).toContain("No configuration changes");
      expect(count()).toBe(1);

      const editor = join(directory, "editor.mjs");
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(
          editor,
          `import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
writeFileSync(file, readFileSync(file, "utf8").replace("harness: codex", "harness: claude"));
`,
        ),
      );
      const edited = run(
        directory,
        ["edit", "agent", "developer"],
        `${process.execPath} ${editor}`,
      );
      expect(edited.status, edited.stderr).toBe(0);
      expect(edited.stdout).toContain("Changed agent developer");
      expect(count()).toBe(2);
      expect(run(directory, ["log", "agent", "developer"]).stdout).toContain("2\tlocal admin\t");

      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(join(exported, "agents/developer.md"), "invalid"),
      );
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(
          join(exported, "projects/acme-project/loops/implement.md"),
          "invalid",
        ),
      );
      const invalid = run(directory, ["import", exported]);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("agents/developer.md");
      expect(invalid.stderr).toContain("loops/implement.md");
      expect(count()).toBe(2);
      expect(run(directory, ["export", exported]).status).toBe(0);

      const staleEditor = join(directory, "stale-editor.mjs");
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(
          staleEditor,
          `import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const yaml = ${jsonKey(join(exported, "usine.yaml"))};
writeFileSync(yaml, readFileSync(yaml, "utf8").replace("poll_interval: 60", "poll_interval: 45"));
execFileSync(process.execPath, [${jsonKey(cli)}, "config", "import", ${jsonKey(exported)}, "--message", "Concurrent import"]);
writeFileSync(process.argv[2], readFileSync(process.argv[2], "utf8").replace("harness: claude", "harness: codex"));
`,
        ),
      );
      const stale = run(
        directory,
        ["edit", "agent", "developer"],
        `${process.execPath} ${staleEditor}`,
      );
      expect(stale.status, stale.stdout).toBe(1);
      expect(stale.stderr).toContain("Configuration changed from revision 2 to 3");
      expect(count()).toBe(3);
      expect(run(directory, ["log", "settings", "instance"]).stdout).toContain("Concurrent import");
      database.close();
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 90_000 },
);

it.live(
  "pauses imported loops atomically and preserves the migration's pause state",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      expect(run(directory, ["log"]).status).toBe(0);
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      try {
        expect(database.prepare("SELECT * FROM usine_loop_runtime").all()).toEqual([]);
        const loop = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.readFileString(join(directory, "loops/implement.md")),
        );
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(join(directory, "loops/review.md"), loop),
        );
        database.exec(
          "CREATE TRIGGER refuse_loop_pause BEFORE INSERT ON usine_loop_runtime BEGIN SELECT RAISE(ABORT, 'pause unavailable'); END",
        );
        const refused = run(directory, ["import", directory]);
        expect(refused.status).toBe(1);
        expect(
          database.prepare("SELECT count(*) AS count FROM usine_configuration_revisions").get()
            ?.count,
        ).toBe(1);
        expect(
          database
            .prepare(
              "SELECT * FROM usine_configuration_entities WHERE key = 'loop:acme-project/review'",
            )
            .all(),
        ).toEqual([]);
        database.exec("DROP TRIGGER refuse_loop_pause");
        const imported = run(directory, ["import", directory]);
        expect(imported.status, imported.stderr).toBe(0);
        expect(database.prepare("SELECT * FROM usine_loop_runtime").all()).toEqual([
          { loop_name: "acme-project/review", paused: 1 },
        ]);
        database
          .prepare(
            "UPDATE usine_loop_runtime SET paused = 0 WHERE loop_name = 'acme-project/review'",
          )
          .run();
        expect(run(directory, ["import", directory]).status).toBe(0);
        expect(
          database
            .prepare(
              "SELECT paused FROM usine_loop_runtime WHERE loop_name = 'acme-project/review'",
            )
            .get()?.paused,
        ).toBe(0);
      } finally {
        database.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 30_000 },
);

it.live(
  "imports and edits a quarantined stored loop and keeps one that the folder doesn't contain",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const fs = yield* FileSystem.FileSystem;
      expect(run(directory, ["import", directory]).status).toBe(0);
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      const storedLoop = () =>
        database
          .prepare(
            "SELECT json_extract(value, '$.value.outcomeLabels') AS labels FROM usine_configuration_entities WHERE key = 'loop:acme-project/implement'",
          )
          .all();
      // An earlier version stored the loop with outcome labels, so the store quarantines it.
      const quarantine = () =>
        database.exec(
          "UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('[\"review\"]')) WHERE key = 'loop:acme-project/implement'",
        );
      try {
        quarantine();

        const withoutLoop = join(directory, "without-loop");
        yield* fs.makeDirectory(join(withoutLoop, "agents"), { recursive: true });
        yield* fs.makeDirectory(join(withoutLoop, "loops"));
        yield* fs.copyFile(join(directory, "usine.yaml"), join(withoutLoop, "usine.yaml"));
        yield* fs.copyFile(
          join(directory, "agents/developer.md"),
          join(withoutLoop, "agents/developer.md"),
        );
        const kept = run(directory, ["import", withoutLoop]);
        expect(kept.status, kept.stderr).toBe(0);
        expect(kept.stdout).toContain("No configuration changes.");
        expect(storedLoop()).toEqual([{ labels: '["review"]' }]);

        const opened = join(directory, "opened.md");
        const editor = join(directory, "quarantine-editor.mjs");
        yield* fs.writeFileString(
          editor,
          `import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
const [, , opened, file] = process.argv;
copyFileSync(file, opened);
writeFileSync(file, readFileSync(file, "utf8").replace("outcome_labels:\\n  - review\\n", ""));
`,
        );
        const edited = run(
          directory,
          ["edit", "loop", "acme-project/implement"],
          `${process.execPath} ${editor} ${opened}`,
        );
        expect(edited.status, edited.stderr).toBe(0);
        expect(edited.stdout).toContain("Changed loop acme-project/implement");
        const text = yield* fs.readFileString(opened);
        expect(text).toContain("outcome_labels:\n  - review\n");
        expect(text).toContain("Implement #{{ item.number }}.");
        expect(storedLoop()).toEqual([{ labels: null }]);

        quarantine();
        const replaced = run(directory, ["import", directory]);
        expect(replaced.status, replaced.stderr).toBe(0);
        expect(replaced.stdout).toContain("Changed loop acme-project/implement");
        expect(storedLoop()).toEqual([{ labels: null }]);
      } finally {
        database.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 60_000 },
);

const migration = { repositories: ["acme/one", "acme/two"], loops: ["implement"] };

it.live(
  "migrates a part-1 store with two repositories as one revision",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(
          join(directory, "usine.yaml"),
          stringify({
            version: 1,
            operator: "operator",
            repos: migration.repositories.map((name) => ({
              name,
              lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
            })),
          }),
        ),
      );
      for (const name of migration.loops)
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            join(directory, `loops/${name}.md`),
            "---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n---\nImplement #{{ item.number }}.\n",
          ),
        );
      const root = InstanceDirectory.make(directory);
      const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
      const legacyStore = Layer.mergeAll(sqliteConfigurationLayer, InstanceFolder.layer).pipe(
        Layer.provide(parser),
        Layer.provide(localSqliteLayer(root)),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const instance = yield* (yield* InstanceFolder).load(root);
        const store = yield* ConfigurationStore;
        const current = yield* store.read;
        const decodedValue2 = configurationEntities(instance);
        yield* store.commit({
          expected: current.number,
          actor: instance.config.operator,
          message: Option.some("Part 1 configuration"),
          changes: configurationDiff([], decodedValue2),
        });
      }).pipe(Effect.provide(legacyStore), Effect.scoped);
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      try {
        database
          .prepare("INSERT INTO usine_loop_runtime (loop_name, paused) VALUES ('implement', 1)")
          .run();
        // An earlier version stored labels for the whole instance, under their names.
        for (const [position, label] of [
          { name: "ready", color: "0e8a16" },
          { name: "wontfix" },
        ].entries())
          database
            .prepare(
              "INSERT INTO usine_configuration_entities (key, position, value) VALUES (?, ?, ?)",
            )
            .run(
              `label:${label.name}`,
              1000 + position,
              jsonKey({ key: { kind: "label", identifier: label.name }, value: label }),
            );
        const exported = join(directory, "exported");
        const result = run(directory, ["export", exported]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Exported revision 2");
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
        const awaited7 = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.readFileString(join(exported, "usine.yaml")),
        );
        const config = yield* Schema.decodeUnknownEffect(UsineConfig)(parse(awaited7));
        expect(config.version).toBe(2);
        expect(config.projects).toHaveLength(migration.repositories.length);
        for (const project of config.projects) {
          expect(project.lanes[0]?.name).toBe("Ready");
          // The conversion moves the labels into the projects, in the same revision.
          expect(project.labels.map(({ name }) => name)).toEqual(["ready", "wontfix"]);
          expect(
            database
              .prepare("SELECT paused FROM usine_loop_runtime WHERE loop_name = ?")
              .get(`${project.id}/implement`)?.paused,
          ).toBe(1);
          for (const name of migration.loops) {
            const loop = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
              fileSystem.readFileString(join(exported, `projects/${project.id}/loops/${name}.md`)),
            );
            expect(loop).toContain("Implement #{{ item.number }}.");
          }
        }
        const reimported = run(directory, ["import", exported]);
        expect(reimported.status, reimported.stderr).toBe(0);
        expect(reimported.stdout).toContain("No configuration changes.");
        expect(
          database.prepare("SELECT count(*) AS count FROM usine_configuration_revisions").get()
            ?.count,
        ).toBe(2);
      } finally {
        database.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 60_000 },
);

it.live(
  "preserves authored loops and revisions when migration has an unmatched selector",
  () =>
    Effect.gen(function* () {
      const directory = yield* directoryFixture;
      const repos = [
        { name: "acme/one", tags: ["app"] },
        { name: "acme/two", tags: ["other"] },
      ];
      yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.writeFileString(join(directory, "usine.yaml"), stringify({ version: 1, repos })),
      );
      const selector = "selector: { repos: [acme/one], tags: [other] }\n";
      for (const name of ["implement", "review"])
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(
            join(directory, `loops/${name}.md`),
            `---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n${selector}---\nImplement.\n`,
          ),
        );
      const root = InstanceDirectory.make(directory);
      const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
      const legacyStore = Layer.mergeAll(sqliteConfigurationLayer, InstanceFolder.layer).pipe(
        Layer.provide(parser),
        Layer.provide(localSqliteLayer(root)),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const instance = yield* (yield* InstanceFolder).load(root);
        const store = yield* ConfigurationStore;
        const current = yield* store.read;
        const decodedValue4 = configurationEntities(instance);
        yield* store.commit({
          expected: current.number,
          actor: instance.config.operator,
          message: Option.some("Part 1 configuration"),
          changes: configurationDiff([], decodedValue4),
        });
      }).pipe(Effect.provide(legacyStore), Effect.scoped);
      const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
      try {
        const entities = () =>
          database.prepare("SELECT * FROM usine_configuration_entities ORDER BY key").all();
        const before = entities();
        const result = run(directory, ["export", join(directory, "exported")]);
        expect(result.status).not.toBe(0);
        for (const name of ["implement", "review"])
          expect(result.stdout + result.stderr).toContain(`Cannot migrate loop ${name}: selector`);
        expect(entities()).toEqual(before);
        expect(
          database.prepare("SELECT count(*) AS count FROM usine_configuration_revisions").get()
            ?.count,
        ).toBe(1);
      } finally {
        database.close();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { timeout: 30_000 },
);
