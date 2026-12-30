import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  commit,
  configurationDiff,
  configurationEntities,
  validateConfiguration,
} from "../src/configuration/store.ts";
import { sqliteConfigurationLayer } from "../src/configuration/sqlite/store.ts";
import { revertConfiguration } from "../src/configuration/revert.ts";
import { EffectRegistry } from "../src/effect.ts";
import { PluginCatalog } from "../src/plugin/plugin.ts";
import { StreamCatalog } from "../src/stream/catalog.ts";
import { ConfigurationFolder } from "../src/configuration/folder.ts";
import { ConfigFileError, InstancePath } from "../src/file.ts";
import { InstanceFolder } from "../src/instance-folder.ts";
import { admitsBrain, brainAdmissionProblems } from "../src/instance/admission.ts";
import {
  eligibleWorkersForAgent,
  LoadedInstance,
  loopTargets,
  targetedWorkerNames,
} from "../src/instance/instance.ts";
import { QuarantinedLoopFile, QuarantinedStoredLoop } from "../src/loop.ts";
import {
  ConfigParser,
  formatAgent,
  formatLoop,
  RETIRED_OUTCOME_LABELS_MESSAGE,
} from "../src/parser.ts";
import { AgentName } from "@usine/core/agent";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { WorkerName } from "@usine/core/worker";
import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  SchemaIssue,
} from "effect";
import { testParserLayer, testStreams } from "./support/streams.ts";

const configLayer = Layer.mergeAll(
  testParserLayer,
  ConfigurationFolder.layer.pipe(Layer.provide(testParserLayer)),
  InstanceFolder.layer.pipe(Layer.provide(testParserLayer)),
).pipe(Layer.provideMerge(NodeServices.layer));

const writeFiles = (root: string, files: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [relative, content] of files) {
      const full = path.join(root, relative);
      yield* fs.makeDirectory(path.dirname(full), { recursive: true });
      yield* fs.writeFileString(full, content);
    }
  });

const twoWorkerYaml = `version: 2
repos:
  - name: acme/app
projects:
  - id: app
    name: App
    repositories: [acme/app]
workers:
  - name: worker-a
    kind: local
  - name: worker-b
    kind: local
`;

const heterogeneousSshYaml = `version: 2
repos:
  - name: acme/app
projects:
  - id: app
    name: App
    repositories: [acme/app]
workers:
  - name: dedicated-host
    kind: ssh
    destination: dedicated.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [opencode-go]
  - name: pool-worker
    kind: ssh
    destination: pool.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [openai-responses]
`;

/**
 * Makes a SQLite store in a new temporary folder. Returns how to open it as a server that has
 * loaded the plugins of `streams`, with that server's parser.
 */
const temporaryStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  return (streams: ReadonlyArray<StreamDescriptor>) =>
    Layer.build(
      sqliteConfigurationLayer.pipe(
        Layer.provideMerge(
          // Fresh, because the test's own parser knows every stream.
          Layer.fresh(ConfigParser.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                MarcbachmannCelLayer,
                StreamCatalog.make(streams),
                Layer.succeed(EffectRegistry, { specs: [] }),
                Layer.succeed(PluginCatalog, {
                  ...PluginCatalog.defaultValue(),
                  bundled: [PluginName.make("github")],
                }),
              ),
            ),
          ),
        ),
        Layer.provide(sqlite),
      ),
    ).pipe(
      Effect.map((services) => ({
        ...Context.get(services, ConfigurationStore),
        parser: Context.get(services, ConfigParser),
      })),
    );
});

/** The streams of a server whose GitHub plugin isn't loaded. */
const withoutGitHub = testStreams.filter(({ name }) => name === "schedule");

const metadata = {
  actor: Option.none(),
  time: DateTime.makeUnsafe("2026-10-19T12:00:00Z"),
  message: Option.none(),
  saver: undefined,
};

const zero = ConfigurationRevisionNumber.make(0);
const workerA = WorkerName.make("worker-a");
const workerB = WorkerName.make("worker-b");
const workerC = WorkerName.make("worker-c");

describe("worker targeting", () => {
  it.effect("round-trips optional workers in agent and loop YAML frontmatter", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;

      const untargetedAgent = yield* parser.parseAgentFile(
        InstancePath.make("agents/plain.md"),
        "---\nharness: codex\nmodel: gpt-5\neffort: medium\n---\nWork.\n",
      );
      expect(Option.isNone(untargetedAgent.workers)).toBe(true);
      expect(formatAgent(untargetedAgent)).not.toContain("workers:");

      const targetedAgent = yield* parser.parseAgentFile(
        InstancePath.make("agents/targeted.md"),
        "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [worker-a, worker-b]\n---\nWork.\n",
      );
      expect(targetedAgent.workers).toEqual(Option.some([workerA, workerB]));
      expect(targetedAgent.agent.workers).toEqual(Option.some([workerA, workerB]));
      const formattedAgent = formatAgent(targetedAgent);
      expect(formattedAgent).toContain("workers:");
      const reparsedAgent = yield* parser.parseAgentFile(
        InstancePath.make("agents/targeted.md"),
        formattedAgent,
      );
      expect(reparsedAgent.workers).toEqual(targetedAgent.workers);

      const untargetedLoop = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/plain.md"),
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: plain\n---\nDo work.\n",
      );
      expect(Option.isNone(untargetedLoop.workers)).toBe(true);
      expect(formatLoop(untargetedLoop)).not.toContain("workers:");

      const targetedLoop = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/targeted.md"),
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: targeted\nworkers: [worker-a]\n---\nDo work.\n",
      );
      expect(targetedLoop.workers).toEqual(Option.some([workerA]));
      const formattedLoop = formatLoop(targetedLoop);
      expect(formattedLoop).toContain("workers:");
      const reparsedLoop = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/targeted.md"),
        formattedLoop,
      );
      expect(reparsedLoop.workers).toEqual(targetedLoop.workers);
    }).pipe(Effect.provide(configLayer)),
  );

  it.effect("rejects empty, duplicate, and non-kebab-case worker lists in frontmatter", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      for (const bad of ["[]", "[worker-a, worker-a]", "[Bad_Worker]"]) {
        const agentErr = yield* parser
          .parseAgentFile(
            InstancePath.make("agents/bad.md"),
            `---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: ${bad}\n---\nWork.\n`,
          )
          .pipe(Effect.flip);
        expect(agentErr.stage).toBe("schema");

        const loopErr = yield* parser
          .parseLoopFile(
            InstancePath.make("projects/app/loops/bad.md"),
            `---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: bad\nworkers: ${bad}\n---\nWork.\n`,
          )
          .pipe(Effect.flip);
        expect(loopErr.stage).toBe("schema");
      }
    }).pipe(Effect.provide(configLayer)),
  );

  it("intersects loop and agent worker targets when both are set", () => {
    expect(targetedWorkerNames(Option.none(), Option.none())).toEqual(Option.none());
    expect(targetedWorkerNames(Option.some([workerA]), Option.none())).toEqual(
      Option.some([workerA]),
    );
    expect(targetedWorkerNames(Option.none(), Option.some([workerB]))).toEqual(
      Option.some([workerB]),
    );
    expect(
      targetedWorkerNames(Option.some([workerA, workerB]), Option.some([workerB, workerC])),
    ).toEqual(Option.some([workerB]));
    expect(targetedWorkerNames(Option.some([workerA]), Option.some([workerB]))).toEqual(
      Option.some([]),
    );

    const workers = [{ name: workerA }, { name: workerB }, { name: workerC }];
    const agent = { name: AgentName.make("dev"), workers: Option.some([workerA, workerB]) };
    const otherAgent = AgentName.make("other");
    expect(eligibleWorkersForAgent(workers, agent, []).map(({ name }) => name)).toEqual([
      workerA,
      workerB,
    ]);
    // Loops referencing a different agent must be ignored when computing eligible workers.
    expect(
      eligibleWorkersForAgent(workers, agent, [
        { agent: otherAgent, workers: Option.some([workerC]) },
      ]).map(({ name }) => name),
    ).toEqual([workerA, workerB]);
    expect(
      eligibleWorkersForAgent(workers, agent, [
        { agent: otherAgent, workers: Option.some([workerC]) },
        { agent: agent.name, workers: Option.some([workerB]) },
      ]).map(({ name }) => name),
    ).toEqual([workerB]);
  });

  it.effect(
    "rejects direct LoadedInstance construction when an agent targets an unknown worker",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const config = yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), twoWorkerYaml);
        const badAgent = yield* parser.parseAgentFile(
          InstancePath.make("agents/bad.md"),
          "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [missing-worker]\n---\nWork.\n",
        );
        const issue = yield* LoadedInstance.makeEffect({
          config,
          agents: [badAgent],
          invalidAgents: [],
          loops: [],
          quarantinedLoops: [],
          warnings: [],
        }).pipe(Effect.flip);
        expect(SchemaIssue.makeFormatterDefault()(issue)).toContain(
          "Expected every agent and loop to reference only loaded agents, workers, and registry entries",
        );
      }).pipe(Effect.provide(configLayer)),
  );

  it.effect(
    "rejects unknown worker names and disjoint loop/agent worker targets on folder load and draft check",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* ConfigurationFolder;
        const permissive = yield* InstanceFolder;

        const unknownAgentDir = yield* fs.makeTempDirectoryScoped({
          prefix: "usine-wt-unknown-agent-",
        });
        const unknownAgentRoot = InstanceDirectory.make(unknownAgentDir);
        yield* writeFiles(unknownAgentRoot, [
          ["usine.yaml", twoWorkerYaml],
          [
            "agents/valid.md",
            "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [worker-a]\n---\nWork.\n",
          ],
          [
            "agents/dev.md",
            "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [missing-worker]\n---\nWork.\n",
          ],
          [
            "projects/app/loops/run.md",
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\n---\nWork.\n",
          ],
        ]);
        const unknownAgentErr = yield* folder.load(unknownAgentRoot).pipe(Effect.flip);
        expect(unknownAgentErr._tag).toBe("ConfigurationInvalid");
        expect(unknownAgentErr.problems.flatMap(({ details }) => details)).toContainEqual(
          expect.objectContaining({
            path: ["workers"],
            message: expect.stringContaining('"missing-worker"'),
          }),
        );
        expect(
          unknownAgentErr.problems.some(({ message }) => message.includes("from the agent.")),
        ).toBe(true);

        const loadedPermissive = yield* permissive.load(unknownAgentRoot);
        expect(loadedPermissive.agents.map(({ name }) => name)).toEqual([AgentName.make("valid")]);
        expect(loadedPermissive.invalidAgents).toHaveLength(1);
        expect(loadedPermissive.invalidAgents[0]?.error.details).toEqual([
          expect.objectContaining({
            path: ["workers"],
            message: expect.stringContaining("from the agent."),
          }),
        ]);
        expect(loadedPermissive.quarantinedLoops).toHaveLength(1);

        const overlappingDir = yield* fs.makeTempDirectoryScoped({
          prefix: "usine-wt-overlapping-",
        });
        const overlappingRoot = InstanceDirectory.make(overlappingDir);
        yield* writeFiles(overlappingRoot, [
          ["usine.yaml", twoWorkerYaml],
          [
            "agents/dev.md",
            "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [worker-a]\n---\nWork.\n",
          ],
          [
            "projects/app/loops/run.md",
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\nworkers: [worker-a, worker-b]\n---\nWork.\n",
          ],
        ]);
        const loadedOverlap = yield* folder.load(overlappingRoot);
        expect(loadedOverlap.loops).toHaveLength(1);

        const disjointDir = yield* fs.makeTempDirectoryScoped({ prefix: "usine-wt-disjoint-" });
        const disjointRoot = InstanceDirectory.make(disjointDir);
        yield* writeFiles(disjointRoot, [
          ["usine.yaml", twoWorkerYaml],
          [
            "agents/dev.md",
            "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [worker-a]\n---\nWork.\n",
          ],
          [
            "projects/app/loops/run.md",
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\nworkers: [worker-b]\n---\nWork.\n",
          ],
        ]);
        const disjointErr = yield* folder.load(disjointRoot).pipe(Effect.flip);
        expect(disjointErr._tag).toBe("ConfigurationInvalid");
        expect(disjointErr.problems.flatMap(({ details }) => details)).toContainEqual(
          expect.objectContaining({
            path: ["workers"],
            message: expect.stringContaining("do not overlap"),
          }),
        );

        const unknownLoopDir = yield* fs.makeTempDirectoryScoped({
          prefix: "usine-wt-unknown-loop-",
        });
        const unknownLoopRoot = InstanceDirectory.make(unknownLoopDir);
        yield* writeFiles(unknownLoopRoot, [
          ["usine.yaml", twoWorkerYaml],
          ["agents/dev.md", "---\nharness: codex\nmodel: gpt-5\neffort: medium\n---\nWork.\n"],
          [
            "projects/app/loops/run.md",
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\nworkers: [ghost]\nselector:\n  repos: [acme/missing]\n---\nWork.\n",
          ],
        ]);
        const unknownLoopErr = yield* folder.load(unknownLoopRoot).pipe(Effect.flip);
        expect(unknownLoopErr._tag).toBe("ConfigurationInvalid");
        expect(unknownLoopErr.problems.flatMap(({ details }) => details)).toContainEqual(
          expect.objectContaining({
            path: ["workers"],
            message: expect.stringContaining('"ghost"'),
          }),
        );
        // The loop's message has one line for each reference that doesn't resolve.
        expect(unknownLoopErr.problems.flatMap(({ message }) => message.split("\n"))).toEqual([
          expect.stringContaining("from the loop."),
          expect.stringContaining('Unknown repositories in selector.repos: "acme/missing"'),
        ]);
      }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.effect("admits an agent of an imported folder that only its loop keeps off a worker", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* ConfigurationFolder;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-wt-narrowed-" });
      const root = InstanceDirectory.make(directory);
      const loop = (workers: string) =>
        [
          "projects/app/loops/run.md",
          `---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: go-any\n${workers}---\nWork.\n`,
        ] as const;
      yield* writeFiles(root, [
        ["usine.yaml", heterogeneousSshYaml],
        [
          "agents/go-any.md",
          "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
        ],
        loop("workers: [dedicated-host]\n"),
      ]);
      const loaded = yield* folder.load(root);
      expect(loaded.agents).toHaveLength(1);

      yield* writeFiles(root, [loop("")]);
      const refused = yield* folder.load(root).pipe(Effect.flip);
      expect(refused.problems.map(({ message }) => message)).toEqual([
        expect.stringContaining('on worker "pool-worker"'),
      ]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("keeps the targets of a stored loop valid while its plugin isn't loaded", () =>
    Effect.gen(function* () {
      const open = yield* temporaryStore;
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        heterogeneousSshYaml,
      );
      // pool-worker doesn't admit this agent, so only the loop's target makes it valid.
      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/go-any.md"),
        "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
      );
      const loop = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/on-host.md"),
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: go-any\nworkers: [dedicated-host]\n---\nWork.\n",
      );
      const entities = configurationEntities(
        LoadedInstance.make({
          config,
          agents: [agent],
          invalidAgents: [],
          loops: [loop],
          quarantinedLoops: [],
          warnings: [],
        }),
      );
      const loaded = yield* open(testStreams);
      yield* loaded.commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });

      const unloaded = yield* open(withoutGitHub);
      const { instance, number } = yield* unloaded.read;
      assert(Option.isSome(instance));
      expect(instance.value.quarantinedLoops).toHaveLength(1);

      const changeOf = (kind: "agent" | "worker", identifier: string, workers?: Array<string>) => {
        const key = ConfigurationEntityKey.make({
          kind,
          identifier: ConfigurationEntityId.make(identifier),
        });
        const stored = entities.find((entry) => entry.key.key === key.key);
        assert(stored !== undefined);
        return ConfigurationChange.make({
          key,
          before: Option.some(stored.value),
          after:
            workers === undefined
              ? Option.none()
              : Option.some({ ...Object(stored.value), workers }),
        });
      };
      for (const { change, message } of [
        {
          change: changeOf("worker", "dedicated-host"),
          message: 'Unknown workers in workers: "dedicated-host"',
        },
        { change: changeOf("agent", "go-any", ["pool-worker"]), message: "do not overlap" },
      ]) {
        const refused = yield* unloaded
          .commit({ expected: number, changes: [change], ...metadata })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map((problem) => problem.message).join("\n")).toContain(message);
      }

      // A worker that no loop targets can go, and the loop runs again once its plugin is back.
      yield* unloaded.commit({
        expected: number,
        changes: [changeOf("worker", "pool-worker")],
        ...metadata,
      });
      const restored = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(restored.instance));
      expect(restored.instance.value.loops.map(({ name }) => name)).toEqual(["app/on-host"]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  /** Stores `app/work`, on GitHub, for `worker-a`, and returns how to open its store. */
  const storedGitHubLoop = Effect.gen(function* () {
    const open = yield* temporaryStore;
    const parser = yield* ConfigParser;
    const entities = configurationEntities(
      LoadedInstance.make({
        config: yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), twoWorkerYaml),
        agents: [
          yield* parser.parseAgentFile(
            InstancePath.make("agents/dev.md"),
            "---\nharness: codex\nmodel: gpt-5\neffort: medium\n---\nWork.\n",
          ),
        ],
        invalidAgents: [],
        loops: [
          yield* parser.parseLoopFile(
            InstancePath.make("projects/app/loops/work.md"),
            "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: dev\nworkers: [worker-a]\n---\nWork.\n",
          ),
        ],
        quarantinedLoops: [],
        warnings: [],
      }),
    );
    const stored = (key: string) => {
      const found = entities.find((entity) => entity.key.key === key);
      assert(found !== undefined);
      return found;
    };
    const loop = stored("loop:app/work");
    /** Returns the change of the loop's fields to `fields`. */
    const edit = (fields: Schema.JsonObject) =>
      ConfigurationChange.make({
        key: loop.key,
        before: Option.some(loop.value),
        after: Option.some({ ...Object(loop.value), ...fields }),
      });
    return { open, entities, stored, loop, edit };
  });

  it.live("reverts a worker change of a stored loop while its plugin isn't loaded", () =>
    Effect.gen(function* () {
      const { open, entities, stored, edit } = yield* storedGitHubLoop;
      const added = stored("worker:worker-b");
      const loaded = yield* open(testStreams);
      yield* loaded.commit({
        expected: zero,
        changes: configurationDiff(
          [],
          entities.filter((entity) => entity !== added),
        ),
        ...metadata,
      });
      const target = yield* loaded.commit({
        expected: ConfigurationRevisionNumber.make(1),
        changes: [
          ConfigurationChange.make({
            key: added.key,
            before: Option.none(),
            after: Option.some(added.value),
          }),
          edit({ workers: ["worker-b"] }),
        ],
        ...metadata,
      });

      const unloaded = yield* open(withoutGitHub);
      const current = yield* unloaded.read;
      const history = yield* unloaded.list(Option.none());
      const changes = yield* revertConfiguration(unloaded.parser, target, history, current);
      yield* unloaded.commit({ expected: current.number, changes, ...metadata });

      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      expect(instance.value.config.workers.map(({ name }) => name)).toEqual([workerA]);
      expect(instance.value.loops.map(({ name, workers }) => [name, workers])).toEqual([
        ["app/work", Option.some([workerA])],
      ]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("stores only a readable edit of a loop whose plugin isn't loaded", () =>
    Effect.gen(function* () {
      const { open, entities, loop, edit } = yield* storedGitHubLoop;
      yield* (yield* open(testStreams)).commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });
      const unloaded = yield* open(withoutGitHub);
      const expected = ConfigurationRevisionNumber.make(1);

      const elsewhere = ConfigurationChange.make({
        key: ConfigurationEntityKey.make({
          kind: "loop",
          identifier: ConfigurationEntityId.make("other/work"),
        }),
        before: Option.none(),
        after: Option.some({ ...Object(loop.value), name: "other/work" }),
      });
      for (const { change, messages } of [
        { change: edit({ workers: [] }), messages: ["workers"] },
        { change: edit({ maxCycles: "many", extra: true }), messages: ["maxCycles", "extra"] },
        { change: edit({ outcomeLabels: ["review"] }), messages: [RETIRED_OUTCOME_LABELS_MESSAGE] },
        {
          change: edit({ name: "app/renamed" }),
          messages: ["Entity identifier does not match its name"],
        },
        { change: edit({ agent: "missing" }), messages: ['Unknown agent "missing"'] },
        { change: elsewhere, messages: ["Expected a loop identifier in an existing project"] },
      ]) {
        const refused = yield* unloaded
          .commit({ expected, changes: [change], ...metadata })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map(({ message }) => message)).toHaveLength(1);
        for (const message of messages) expect(refused.problems[0]?.message).toContain(message);
      }

      yield* unloaded.commit({
        expected,
        changes: [edit({ body: "Work carefully." })],
        ...metadata,
      });
      const { instance } = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(instance));
      expect(instance.value.loops.map(({ name, body }) => [name, body])).toEqual([
        ["app/work", "Work carefully."],
      ]);
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it.live("refuses an entity whose name or project doesn't match its identifier", () =>
    Effect.gen(function* () {
      const { open, entities, stored, loop } = yield* storedGitHubLoop;
      const store = yield* open(testStreams);
      yield* store.commit({
        expected: zero,
        changes: configurationDiff([], entities),
        ...metadata,
      });
      const added = (kind: "agent" | "loop", identifier: string, value: Schema.Json) =>
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind,
            identifier: ConfigurationEntityId.make(identifier),
          }),
          before: Option.none(),
          after: Option.some(value),
        });
      for (const { change, message } of [
        {
          change: added("agent", "copy", stored("agent:dev").value),
          message: "Entity identifier does not match its name",
        },
        {
          change: added("loop", "other/work", { ...Object(loop.value), name: "other/work" }),
          message: "Expected a loop identifier in an existing project: project/loop",
        },
      ]) {
        const refused = yield* store
          .commit({
            expected: ConfigurationRevisionNumber.make(1),
            changes: [change],
            ...metadata,
          })
          .pipe(Effect.flip);
        assert(refused._tag === "ConfigurationInvalid");
        expect(refused.problems.map((problem) => problem.message)).toEqual([message]);
      }
    }).pipe(Effect.scoped, Effect.provide(configLayer)),
  );

  it("keeps the targets of the stored loops that an instance doesn't run", () => {
    const running = {
      name: LoopName.make("app/runs"),
      agent: AgentName.make("dev"),
      workers: Option.none(),
    };
    const error = ConfigFileError.make({
      file: InstancePath.make("projects/app/loops/stored.md"),
      stage: "schema",
      expression: Option.none(),
      message: "Expected a registered stream",
    });
    const stored = (value: Schema.Json) =>
      QuarantinedStoredLoop.make({
        file: error.file,
        error,
        entity: ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({
            kind: "loop",
            identifier: ConfigurationEntityId.make("app/stored"),
          }),
          value,
        }),
      });
    expect(
      loopTargets({
        loops: [running],
        quarantinedLoops: [
          stored({ trigger: { on: "echo.ping" }, agent: "dev", workers: ["worker-b"] }),
          stored({ agent: "dev", workers: [] }),
          QuarantinedLoopFile.make({ file: error.file, error }),
        ],
      }),
    ).toEqual([running, { name: "app/stored", agent: "dev", workers: Option.some([workerB]) }]);
  });

  it.effect("refuses deleting a worker still referenced by an agent or a loop", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(InstancePath.make("usine.yaml"), twoWorkerYaml);
      const agentA = yield* parser.parseAgentFile(
        InstancePath.make("agents/agent-a.md"),
        "---\nharness: codex\nmodel: gpt-5\neffort: medium\nworkers: [worker-a]\n---\nWork.\n",
      );
      const agentAny = yield* parser.parseAgentFile(
        InstancePath.make("agents/agent-any.md"),
        "---\nharness: codex\nmodel: gpt-5\neffort: medium\n---\nWork.\n",
      );
      const loopB = yield* parser.parseLoopFile(
        InstancePath.make("projects/app/loops/on-b.md"),
        "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: agent-any\nworkers: [worker-b]\n---\nWork.\n",
      );
      const instance = LoadedInstance.make({
        config,
        agents: [agentA, agentAny],
        invalidAgents: [],
        loops: [loopB],
        quarantinedLoops: [],
        warnings: [],
      });
      const entities = configurationEntities(instance);
      const saved = yield* commit(
        parser,
        Configuration.empty,
        zero,
        configurationDiff([], entities),
        metadata,
      );

      for (const workerName of ["worker-a", "worker-b"] as const) {
        const key = ConfigurationEntityKey.make({
          kind: "worker",
          identifier: ConfigurationEntityId.make(workerName),
        });
        const existing = entities.find((entry) => entry.key.key === key.key);
        assert(existing !== undefined);
        const failure = yield* commit(
          parser,
          saved.configuration,
          saved.configuration.number,
          [
            ConfigurationChange.make({
              key,
              before: Option.some(existing.value),
              after: Option.none(),
            }),
          ],
          metadata,
        ).pipe(Effect.flip);
        assert(failure._tag === "ConfigurationInvalid");
        expect(failure.problems.some(({ message }) => message.includes(workerName))).toBe(true);
      }
    }).pipe(Effect.provide(configLayer)),
  );

  it.effect(
    "scopes brain admission to each agent's eligible workers, including loop-narrowed targets",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          heterogeneousSshYaml,
        );
        const targetedAgent = yield* parser.parseAgentFile(
          InstancePath.make("agents/go-dedicated.md"),
          "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\nworkers: [dedicated-host]\n---\nWork.\n",
        );
        // Admitted on dedicated-host only; pool-worker lacks opencode-go slot and must not reject it.
        expect(brainAdmissionProblems(config, [targetedAgent], [])).toEqual([]);

        // Without worker targeting or a narrowing loop, pool-worker rejects it.
        const untargetedAgent = yield* parser.parseAgentFile(
          InstancePath.make("agents/go-any.md"),
          "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
        );
        expect(
          brainAdmissionProblems(config, [untargetedAgent], []).map(({ message }) => message),
        ).toEqual([expect.stringContaining('on worker "pool-worker"')]);
        expect(
          config.workers.map((worker) => admitsBrain(untargetedAgent.agent.brain, worker)),
        ).toEqual([true, false]);

        // A single loop narrowing the untargeted agent to dedicated-host admits it.
        const narrowedLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/app/loops/narrowed.md"),
          "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: go-any\nworkers: [dedicated-host]\n---\nWork.\n",
        );
        expect(brainAdmissionProblems(config, [untargetedAgent], [narrowedLoop])).toEqual([]);

        // validateConfiguration (stored commit path) also honors loop-narrowed admission.
        const instance = LoadedInstance.make({
          config,
          agents: [targetedAgent, untargetedAgent],
          invalidAgents: [],
          loops: [narrowedLoop],
          quarantinedLoops: [],
          warnings: [],
        });
        const validated = yield* validateConfiguration(parser, configurationEntities(instance));
        expect(validated.agents).toHaveLength(2);

        // Adding a second loop that targets pool-worker rejects admission on pool-worker.
        const widerLoop = yield* parser.parseLoopFile(
          InstancePath.make("projects/app/loops/wider.md"),
          "---\ntrigger:\n  on: github.issue\n  if: 'true'\nagent: go-any\nworkers: [pool-worker]\n---\nWork.\n",
        );
        expect(
          brainAdmissionProblems(config, [untargetedAgent], [narrowedLoop, widerLoop]).map(
            ({ message }) => message,
          ),
        ).toEqual([expect.stringContaining('on worker "pool-worker"')]);
      }).pipe(Effect.provide(configLayer)),
  );

  it.effect("names the placement of each worker that refuses an agent", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const config = yield* parser.parseUsineYaml(
        InstancePath.make("usine.yaml"),
        `version: 2
repos: []
workers:
  - name: laptop
    kind: local
  - name: sandboxes
    kind: cloudflare
    worker_url: https://usine-sandboxes.acme.workers.dev
    access_client_id_env: USINE_CF_ACCESS_CLIENT_ID
    access_client_secret_env: USINE_CF_ACCESS_CLIENT_SECRET
    image: usine
  - name: machine
    kind: exe.dev
`,
      );
      // OpenCode has no login of its own and doesn't run in a sandbox, so no worker admits it.
      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/go-any.md"),
        "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
      );
      expect(brainAdmissionProblems(config, [agent], []).map(({ message }) => message)).toEqual([
        expect.stringMatching(/on worker "laptop": .* at local:/),
        expect.stringMatching(/on worker "sandboxes": .* at sandbox:/),
        expect.stringMatching(/on worker "machine": .* at ssh:/),
      ]);
    }).pipe(Effect.provide(configLayer)),
  );

  it.effect(
    "skips agent worker-reference checks in a mixed draft when usine.yaml fails schema validation",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          heterogeneousSshYaml,
        );
        const targetedAgent = yield* parser.parseAgentFile(
          InstancePath.make("agents/worker-agent.md"),
          "---\nharness: claude\nmodel: claude-sonnet-4-6\neffort: medium\nworkers: [dedicated-host]\n---\nWork.\n",
        );
        const [agentEntity] = configurationEntities(
          LoadedInstance.make({
            config,
            agents: [targetedAgent],
            invalidAgents: [],
            loops: [],
            quarantinedLoops: [],
            warnings: [],
          }),
        ).filter(({ key }) => key.kind === "agent");
        assert(agentEntity !== undefined);
        const failure = yield* validateConfiguration(parser, [
          ConfigurationEntity.make({
            key: ConfigurationEntityKey.make({
              kind: "settings",
              identifier: ConfigurationEntityId.make("instance"),
            }),
            value: { version: 3 },
          }),
          agentEntity,
        ]).pipe(Effect.flip);
        assert(failure._tag === "ConfigurationInvalid");
        expect(failure.problems.some(({ file }) => file === "agents/worker-agent.md")).toBe(false);
        expect(failure.problems.some(({ file }) => file === "settings:instance")).toBe(true);
      }).pipe(Effect.provide(configLayer)),
  );
});
