import { AgentFile } from "../src/agent.ts";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { migrateProjects } from "../src/project/operations.ts";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient } from "effect/sql";
import { assert, describe, expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { OperatorLogin } from "@usine/core/operator";
import { makeExpressionEngine, MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Equal,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import {
  CapabilityProfile,
  catalog,
  HarnessCatalog,
  HarnessDescriptor,
  Lacking,
} from "@usine/agents/harness";
import {
  brainAdmissionProblems,
  supervisorAdmissionProblems,
  supervisorHarnesses,
} from "../src/instance/admission.ts";
import { LoadedInstance } from "../src/instance/instance.ts";
import { DeclaredLabel, GitHubLabelColor, GitHubLabelName } from "@usine/core/label";
import { Project } from "../src/project/project.ts";
import { Settings, UsineConfig } from "../src/factory.ts";
import {
  ConfigParser,
  INSTANCE_LABELS_MESSAGE,
  makeConfigParser,
  RETIRED_CI_ON_GREEN_MESSAGE,
  RETIRED_OUTCOME_LABELS_MESSAGE,
} from "../src/parser.ts";
import { EffectRegistry } from "../src/effect.ts";
import { StreamCatalog } from "../src/stream/catalog.ts";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { testParserLayer, testStreamCatalog, testStreams } from "./support/streams.ts";
import { CI_WITHOUT_GREEN_LABELS_MESSAGE } from "../src/configuration/upgrade.ts";
import { LoopFile, QuarantinedStoredLoop } from "../src/loop.ts";
import { CycleLimit } from "@usine/core/cycle-budget";
import { InstancePath } from "../src/file.ts";
import { writeYaml } from "../src/yaml/writer.ts";
import {
  commit,
  configurationDiff,
  configurationEntities,
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  quarantinedStoredLoops,
  revertConfiguration,
} from "../src/configuration/store.ts";
import {
  ConfigurationFolder,
  formatConfigurationEntity,
  formatQuarantinedLoop,
  formatRevisionEntity,
  parseConfigurationEntity,
} from "../src/configuration/folder.ts";
import { replay } from "../src/configuration/commit.ts";
import { LoopJson } from "../src/configuration/entities.ts";
import { memoryConfigurationLayer } from "../src/configuration/memory.ts";
import {
  sqliteConfigurationLayer,
  storedUpgradeChannel,
} from "../src/configuration/sqlite/store.ts";

const parser = makeConfigParser(makeExpressionEngine(), testStreamCatalog);

const metadata = {
  actor: Option.some(OperatorLogin.make("operator")),
  message: Option.some("Initial configuration"),
  time: DateTime.makeUnsafe("2026-10-28T12:00:00Z"),
};
const zero = ConfigurationRevisionNumber.make(0);
const fixture = Effect.gen(function* () {
  const config = yield* parser.parseUsineYaml(
    InstancePath.make("usine.yaml"),
    `version: 1
operator: operator
repos:
  - name: acme/project
    tags: [app]
    lanes:
      - name: Ready
        sources: [{label: ready}]
workers:
  - name: local
    kind: local
  - name: fallback
    kind: local
settings:
  ci_poll_interval: 30
`,
  );
  const agent = yield* parser.parseAgentFile(
    InstancePath.make("agents/developer.md"),
    "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement the issue.\n",
  );
  const loop = yield* parser.parseLoopFile(
    InstancePath.make("loops/implement.md"),
    `---
trigger:
  on: github.issue
  if: >-
    item.number > 0 &&
    item.title != "This title makes the expression long enough for the YAML writer to fold it"
agent: developer
selector:
  repos: [acme/project]
  tags: [app]
---
Implement #{{ item.number }}.
`,
  );
  return LoadedInstance.make({
    config,
    agents: [agent],
    loops: [loop],
    warnings: [],
    invalidAgents: [],
    quarantinedLoops: [],
  });
});

/** Returns the fixture as projects, each declaring the label of its lane and one more. */
const migratedFixture = (instance: LoadedInstance) =>
  Effect.map(Effect.fromResult(migrateProjects(instance)), (migrated) =>
    LoadedInstance.make({
      ...migrated,
      config: UsineConfig.make({
        ...migrated.config,
        projects: migrated.config.projects.map((project) =>
          Project.make({
            ...project,
            labels: [
              DeclaredLabel.make({
                name: GitHubLabelName.make("ready"),
                color: Option.none(),
                description: Option.none(),
              }),
              DeclaredLabel.make({
                name: GitHubLabelName.make("needs/review"),
                color: Option.some(GitHubLabelColor.make("A2EEEF")),
                description: Option.some("Waits for a review"),
              }),
            ],
          }),
        ),
      }),
    }),
  );

const initialChanges = fixture.pipe(
  Effect.map(configurationEntities),
  Effect.map((entities) => configurationDiff([], entities)),
);
const decodeObject = Schema.decodeUnknownEffect(Schema.JsonObject);
const initialize = Effect.gen(function* () {
  const store = yield* ConfigurationStore;
  const changes = yield* initialChanges;
  return yield* store.commit({ expected: zero, changes, ...metadata });
});

const NO_RESUME = "This test's harness reopens no saved session";

/** The harness catalog, with every profile of `harness` lacking `resume-session`. */
const withoutResume = (harness: string) =>
  HarnessCatalog.make({
    descriptors: catalog.descriptors.map((descriptor) =>
      descriptor.id === harness
        ? HarnessDescriptor.make({
            ...descriptor,
            capabilities: Arr.map(descriptor.capabilities, (profile) =>
              CapabilityProfile.make({
                ...profile,
                supported: profile.supported.filter((supported) => supported !== "resume-session"),
                lacking: [
                  ...profile.lacking,
                  Lacking.make({ capability: "resume-session", reason: NO_RESUME }),
                ],
              }),
            ),
          })
        : descriptor,
    ),
  });

describe("configuration domain without layers", () => {
  it.effect.each(["acme/one", `{ expression: '"acme/one"' }`])(
    "refuses a second schedule match when saving the loop or its project with repository %s",
    (repository) =>
      Effect.gen(function* () {
        const instance = yield* fixture;
        const loop = yield* parser.parseLoopFile(
          InstancePath.make("projects/app/loops/nightly.md"),
          `---
trigger: { on: schedule, cron: '0 3 * * *', if: 'true' }
agent: developer
repository: ${repository}
---
Check the build.
`,
        );
        const entities = (repositories: [string, ...string[]]) =>
          Schema.decodeEffect(UsineConfig)({
            version: 2,
            repos: [{ name: "acme/one" }, { name: "acme/two" }],
            projects: [{ id: "app", name: "App", repositories }],
          }).pipe(
            Effect.map((config) =>
              configurationEntities(LoadedInstance.make({ ...instance, config, loops: [loop] })),
            ),
          );
        const one = yield* entities(["acme/one"]);
        const two = yield* entities(["acme/one", "acme/two"]);
        const saved = yield* commit(
          parser,
          Configuration.empty,
          zero,
          configurationDiff([], one),
          metadata,
        );
        for (const [current, changes] of [
          [Configuration.empty, configurationDiff([], two)],
          [saved.configuration, configurationDiff(one, two)],
        ] as const) {
          const error = yield* commit(parser, current, current.number, changes, metadata).pipe(
            Effect.flip,
          );
          assert(error._tag === "ConfigurationInvalid");
          expect(error.problems.map(({ message }) => message)).toEqual([
            'Loop "app/nightly" matches 2 repositories in its project. A schedule loop with `repository:` must match exactly one repository.',
          ]);
        }
      }),
  );

  it.effect(
    "admits an OpenCode Go agent only on a worker whose gateway holds the plan's slot",
    () =>
      Effect.gen(function* () {
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["openai-responses", "opencode-go"]
            .map(
              (slot) => `  - name: ${slot}-worker
    kind: ssh
    destination: ${slot}.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [${slot}]`,
            )
            .reduce((yaml, worker) => `${yaml}\n${worker}`, "version: 1\nrepos: []\nworkers:"),
        );
        const agent = yield* parser.parseAgentFile(
          InstancePath.make("agents/go.md"),
          "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
        );
        const problems = brainAdmissionProblems(config, [agent]);
        expect(problems.map(({ message }) => message)).toEqual([
          'Agent "go" on worker "openai-responses-worker": opencode cannot run as coding-agent at container: lacks credential-route (OpenCode uses an OpenAI API key, from the attempt or held by the gateway, or an OpenCode Go key held by the gateway; it uses no login of its own)',
        ]);
      }),
  );

  it.effect("refuses a Pi coding agent on an SSH worker before storing configuration", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      const entities = configurationEntities(
        LoadedInstance.make({
          ...instance,
          agents: instance.agents.map((file) =>
            AgentFile.make({ ...file, harness: Harness.make("pi") }),
          ),
        }),
      ).map((entity) =>
        entity.key.kind === "worker"
          ? ConfigurationEntity.make({
              ...entity,
              value: {
                name: entity.key.identifier,
                kind: "ssh",
                destination: "worker.example",
                root: "/srv/usine",
              },
            })
          : entity,
      );
      const result = yield* commit(
        parser,
        Configuration.empty,
        zero,
        configurationDiff([], entities),
        metadata,
      ).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("ConfigurationInvalid");
        if (result.failure._tag === "ConfigurationInvalid") {
          expect(result.failure.problems).toHaveLength(2);
          for (const problem of result.failure.problems) {
            expect(problem.file).toBe("agents/developer.md");
            expect(problem.message).toContain("coding-agent at container: lacks container");
            expect(problem.message).toContain("Pi runs its tools in the orchestrator process");
          }
        }
      }
    }),
  );

  it.effect("admits a supervisor brain only on a harness that can serve the role", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      const withSupervisor = (supervisor: Option.Option<BrainSpec>) =>
        configurationEntities(
          LoadedInstance.make({
            ...instance,
            config: UsineConfig.make({
              ...instance.config,
              settings: Settings.make({ ...instance.config.settings, supervisor }),
            }),
          }),
        );
      const brain = (harness: string, model: string) =>
        BrainSpec.make({
          harness: Harness.make(harness),
          model: ModelId.make(model),
          effort: "low",
        });
      const committed = (entities: ReadonlyArray<ConfigurationEntity>) =>
        commit(parser, Configuration.empty, zero, configurationDiff([], entities), metadata).pipe(
          Effect.result,
        );

      const unset = yield* Option.none<BrainSpec>().pipe(withSupervisor, committed);
      assert(Result.isSuccess(unset), "an instance without a supervisor brain is valid");
      expect(
        Option.flatMap(
          unset.success.configuration.instance,
          ({ config }) => config.settings.supervisor,
        ),
      ).toEqual(Option.none());

      const claude = yield* Option.some(brain("claude", "claude-sonnet-5-5")).pipe(
        withSupervisor,
        committed,
      );
      assert(Result.isSuccess(claude), "Claude Code serves the supervisor role");
      expect(
        Option.map(
          Option.flatMap(
            claude.success.configuration.instance,
            ({ config }) => config.settings.supervisor,
          ),
          ({ harness }) => harness,
        ),
      ).toEqual(Option.some("claude"));

      // Codex keeps its own tools on, which the supervisor's read-only container limits.
      const codex = yield* Option.some(brain("codex", "gpt-5.6-terra")).pipe(
        withSupervisor,
        committed,
      );
      assert(Result.isSuccess(codex), "Codex serves the supervisor role");

      // Every turn after the first reopens the saved session, so a harness that can't reopen one
      // is refused even when it serves every other requirement.
      const unresumable = withoutResume("claude");
      const [refused] = supervisorAdmissionProblems(
        UsineConfig.make({
          ...instance.config,
          settings: Settings.make({
            ...instance.config.settings,
            supervisor: Option.some(brain("claude", "claude-sonnet-5-5")),
          }),
        }),
        unresumable,
      );
      assert(refused !== undefined);
      expect(refused.message).toContain("claude cannot run as supervisor at orchestrator");
      expect(refused.message).toContain(`lacks resume-session (${NO_RESUME})`);
      expect(refused.details?.map(({ path }) => path)).toEqual([
        ["settings", "supervisor", "harness"],
      ]);
    }),
  );

  it.effect("lists, in catalog order, the supervisor harnesses that saving admits", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      /** Returns whether saving admits a supervisor brain on `harness` with `harnesses`. */
      const saves = (harnesses: HarnessCatalog, harness: string) =>
        supervisorAdmissionProblems(
          UsineConfig.make({
            ...instance.config,
            settings: Settings.make({
              ...instance.config.settings,
              supervisor: Option.some(
                BrainSpec.make({
                  harness: Harness.make(harness),
                  model: ModelId.make("some-model"),
                  effort: "low",
                }),
              ),
            }),
          }),
          harnesses,
        ).length === 0;

      expect(supervisorHarnesses()).toEqual(["claude", "codex", "pi"]);
      for (const harnesses of [catalog, withoutResume("claude")]) {
        const listed = supervisorHarnesses(harnesses);
        expect(listed).toEqual(harnesses.ids.filter((harness) => saves(harnesses, harness)));
        expect(listed).not.toContain("opencode");
      }
      expect(supervisorHarnesses(withoutResume("claude"))).toEqual(["codex", "pi"]);
    }),
  );

  it.effect("ignores unordered entity positions and records worker-relative positions", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* fixture;

      const original = configurationEntities(fixtureInstance);
      const workers = original.filter(({ key }) => key.kind === "worker");
      const other = original.filter(({ key }) => key.kind !== "worker");
      expect(configurationDiff(original, [...other.reverse(), ...workers])).toEqual([]);
      const changes = configurationDiff(original, [...other, ...workers.reverse()]);
      expect(changes.map(({ key, position }) => [key.key, position])).toEqual([
        ["worker:fallback", 0],
        ["worker:local", 1],
      ]);
      expect(changes.every(({ before, after }) => Equal.equals(before, after))).toBe(true);
    }),
  );

  it.effect("rejects a stale commit and collects invalid entities without changing the input", () =>
    Effect.gen(function* () {
      const changes = yield* initialChanges;
      const first = yield* commit(parser, Configuration.empty, zero, changes, metadata);
      const stale = yield* commit(parser, first.configuration, zero, [], metadata).pipe(
        Effect.flip,
      );
      expect(stale._tag).toBe("StaleRevision");
      const invalid = changes
        .filter(({ key }) => key.kind === "agent" || key.kind === "worker")
        .map((change) =>
          ConfigurationChange.make({
            ...change,
            before: change.after,
            after: Option.some({ invalid: true }),
          }),
        );
      const failure = yield* commit(
        parser,
        first.configuration,
        first.configuration.number,
        invalid,
        metadata,
      ).pipe(Effect.flip);
      expect(failure._tag).toBe("ConfigurationInvalid");
      if (failure._tag === "ConfigurationInvalid")
        expect(failure.problems.length).toBeGreaterThanOrEqual(2);
      expect(first.configuration.number).toBe(1);
      const worker = changes.find(({ key }) => key.kind === "worker");
      if (worker === undefined) return yield* Effect.die("fixture has no worker");
      const normalized = yield* commit(
        parser,
        first.configuration,
        first.configuration.number,
        [
          ConfigurationChange.make({
            key: worker.key,
            before: worker.after,
            after: Option.some({ name: "local", kind: "local" }),
          }),
        ],
        metadata,
      );
      expect(normalized.revision.changes).toEqual([]);
    }),
  );
});

const adapters = [
  ["memory", memoryConfigurationLayer.pipe(Layer.provide(testParserLayer))],
  [
    "sqlite",
    sqliteConfigurationLayer.pipe(
      Layer.provide(testParserLayer),
      Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
    ),
  ],
] as const;

for (const [name, layer] of adapters)
  describe(`${name} configuration store contract`, () => {
    it.effect("stores defaults and round-trips every entity kind without changes", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        const folder = yield* ConfigurationFolder;
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const root = InstanceDirectory.make(directory);

        const canonical = configurationEntities(fixtureInstance);
        const initial = yield* initialChanges;
        const changes = yield* Effect.forEach(initial, (change) =>
          Effect.gen(function* () {
            if (change.key.kind !== "loop") return change;
            const after = yield* Effect.transposeOption(Option.map(change.after, decodeObject));
            return ConfigurationChange.make({
              ...change,
              after: Option.map(
                after,
                ({ maxCycles: _cycles, permissions: _permissions, ...fields }) => fields,
              ),
            });
          }),
        );
        const revision = yield* store.commit({ expected: zero, changes, ...metadata });
        expect(revision.changes).toEqual(configurationDiff([], canonical));
        const { instance } = yield* store.read;
        if (Option.isNone(instance)) return yield* Effect.die("configuration is uninitialized");
        const exportedInstance = yield* migratedFixture(instance.value);
        yield* folder.export(root, exportedInstance);
        const reloadedInstance = yield* folder.load(root);
        const imported = configurationEntities(reloadedInstance);
        expect(new Set(imported.map(({ key }) => key.kind))).toEqual(
          new Set(["settings", "worker", "repository", "project", "label", "loop", "agent"]),
        );
        expect(
          imported.filter(({ key }) => key.kind === "label").map(({ key }) => key.identifier),
        ).toEqual(["acme-project/ready", "acme-project/needs/review"]);
        const migratedInstance = yield* migratedFixture(instance.value);
        const valueDecoded1 = configurationEntities(migratedInstance);
        expect(configurationDiff(valueDecoded1, imported)).toEqual([]);
        for (const entity of imported) {
          const formattedEntity = yield* formatConfigurationEntity(entity);
          const edited = yield* parseConfigurationEntity(parser, entity.key, formattedEntity);
          expect(configurationDiff([entity], [edited])).toEqual([]);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layer.pipe(
            Layer.provideMerge(ConfigurationFolder.layer.pipe(Layer.provide(testParserLayer))),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );

    it.effect("preserves worker order through imports, value changes, and revision replay", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;

        const original = configurationEntities(fixtureInstance);
        const workers = original.filter(({ key }) => key.kind === "worker");
        const other = original.filter(({ key }) => key.kind !== "worker");
        const [settings, ...rest] = other;
        if (settings === undefined) return yield* Effect.die("fixture has no settings");
        const reordered = [settings, ...[...workers].reverse(), ...rest];
        const added = ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({
            kind: "worker",
            identifier: ConfigurationEntityId.make("new-preferred"),
          }),
          value: { name: "new-preferred", kind: "local", max_concurrent_attempts: 1 },
        });
        const resized = yield* Effect.forEach(original, (entity) =>
          Effect.gen(function* () {
            if (entity.key.kind !== "worker") return entity;
            const valueDecoded4 = yield* decodeObject(entity.value);
            return ConfigurationEntity.make({
              ...entity,
              value: { ...valueDecoded4, max_concurrent_attempts: 2 },
            });
          }),
        );
        for (const candidate of [
          [settings, ...workers, added, ...rest],
          original,
          reordered,
          resized,
          [settings, added, ...[...workers].reverse(), ...rest],
          original,
        ]) {
          const current = yield* store.read;
          const valueDecoded2 = Option.match(current.instance, {
            onNone: () => [],
            onSome: configurationEntities,
          });
          const changes = configurationDiff(valueDecoded2, candidate);
          expect(changes.length).toBeGreaterThan(0);
          if (current.number <= 2)
            expect(changes.map(({ key }) => key.key)).toEqual([added.key.key]);
          const revision = yield* store.commit({ expected: current.number, changes, ...metadata });
          expect(revision.changes.every(({ key }) => key.kind === "worker")).toBe(true);
          for (const entity of other)
            expect(
              (yield* store.list(Option.some(entity.key))).map(({ number }) => number),
            ).toEqual([1]);
          const saved = yield* store.read;
          const savedEntities = Option.map(saved.instance, configurationEntities);
          expect(savedEntities).toEqual(Option.some(candidate));
          expect(configurationDiff(candidate, candidate)).toEqual([]);
        }
        let replayed = Configuration.empty;
        for (const revision of yield* store.changes(zero).pipe(Stream.take(7), Stream.runCollect)) {
          replayed = (yield* commit(parser, replayed, replayed.number, revision.changes, revision))
            .configuration;
          if (revision.number === 4)
            expect(
              Option.map(replayed.instance, ({ config }) => config.workers.map(({ name }) => name)),
            ).toEqual(Option.some(["fallback", "local"]));
        }
        const storedConfiguration = yield* store.read;
        expect(replayed).toEqual(storedConfiguration);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("inserts and removes workers without changing surviving workers' history", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        const initialRevision = yield* initialize;

        let replayed = (yield* commit(
          parser,
          Configuration.empty,
          zero,
          initialRevision.changes,
          initialRevision,
        )).configuration;

        const original = configurationEntities(fixtureInstance);
        const workers = original.filter(({ key }) => key.kind === "worker");
        const other = original.filter(({ key }) => key.kind !== "worker");
        const added = ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({
            kind: "worker",
            identifier: ConfigurationEntityId.make("inserted"),
          }),
          value: { name: "inserted", kind: "local", max_concurrent_attempts: 1 },
        });
        for (let position = 0; position <= workers.length; position++) {
          const candidate = [
            ...other,
            ...workers.slice(0, position),
            added,
            ...workers.slice(position),
          ];
          for (const target of [candidate, original]) {
            const current = yield* store.read;
            const valueDecoded3 = Option.match(current.instance, {
              onNone: () => [],
              onSome: configurationEntities,
            });
            const changes = configurationDiff(valueDecoded3, target);
            expect(changes).toEqual([
              ConfigurationChange.make(
                target === candidate
                  ? {
                      key: added.key,
                      before: Option.none(),
                      after: Option.some(added.value),
                      position,
                    }
                  : { key: added.key, before: Option.some(added.value), after: Option.none() },
              ),
            ]);
            const revision = yield* store.commit({
              expected: current.number,
              changes,
              ...metadata,
            });
            expect(revision.changes).toEqual(changes);
            replayed = (yield* commit(
              parser,
              replayed,
              replayed.number,
              revision.changes,
              revision,
            )).configuration;
            const storedConfiguration = yield* store.read;
            expect(replayed).toEqual(storedConfiguration);
            expect(
              Option.map(replayed.instance, ({ config }) => config.workers.map(({ name }) => name)),
            ).toEqual(
              Option.some(
                target.filter(({ key }) => key.kind === "worker").map(({ key }) => key.identifier),
              ),
            );
          }
        }
        for (const entity of original)
          expect((yield* store.list(Option.some(entity.key))).map(({ number }) => number)).toEqual([
            1,
          ]);
      }).pipe(Effect.provide(layer)),
    );

    it.effect("rejects invalid ordering without writing a revision", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;
        const current = yield* store.read;

        const entities = configurationEntities(fixtureInstance);
        const workers = entities.filter(({ key }) => key.kind === "worker");
        for (const changes of [
          workers.map(({ key, value }) =>
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.some(value),
              position: 1,
            }),
          ),
          ...workers.map(({ key, value }) => [
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.some(value),
              position: workers.length,
            }),
          ]),
          workers.map(({ key, value }) =>
            ConfigurationChange.make({
              key,
              before: Option.some(value),
              after: Option.none(),
              position: 1,
            }),
          ),
          ...entities
            .filter(({ key }) => key.kind !== "worker")
            .map(({ key, value }) => [
              ConfigurationChange.make({
                key,
                before: Option.some(value),
                after: Option.some(value),
                position: 0,
              }),
            ]),
        ]) {
          const failure = yield* store
            .commit({ expected: current.number, changes, ...metadata })
            .pipe(Effect.flip);
          expect(failure._tag).toBe("ConfigurationInvalid");
          const storedConfiguration = yield* store.read;
          expect(storedConfiguration).toEqual(current);
          const entries = yield* store.list(Option.none());
          expect(entries).toHaveLength(1);
        }
      }).pipe(Effect.provide(layer)),
    );

    it.effect("refuses all-exe.dev and mixed workers without writing a revision", () =>
      Effect.gen(function* () {
        const fixtureInstance = yield* fixture;
        const store = yield* ConfigurationStore;
        yield* initialize;
        const current = yield* store.read;

        const workers = configurationEntities(fixtureInstance).filter(
          ({ key }) => key.kind === "worker",
        );
        const toExeDev = workers.map(({ key, value }) =>
          ConfigurationChange.make({
            key,
            before: Option.some(value),
            after: Option.some({ name: key.identifier, kind: "exe.dev" }),
          }),
        );
        for (const changes of [toExeDev, toExeDev.slice(1)]) {
          const failure = yield* store
            .commit({ expected: current.number, changes, ...metadata })
            .pipe(Effect.flip);
          assert(failure._tag === "ConfigurationInvalid", failure._tag);
          expect(failure.problems.map(({ file, message }) => ({ file, message }))).toEqual(
            changes.map(({ key }) => ({
              file: `worker:${key.identifier}`,
              message: `Worker "${key.identifier}" has kind exe.dev, which this version of usine doesn't run. Remove the worker or give it another kind.`,
            })),
          );
          const stored = yield* store.read;
          expect(stored).toEqual(current);
        }
      }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "commits atomically, records before and after, filters history, and replays revisions",
      () =>
        Effect.gen(function* () {
          const store = yield* ConfigurationStore;
          const storedConfiguration = yield* store.read;
          expect(storedConfiguration).toEqual(Configuration.empty);
          const initialRevision = yield* initialize;
          const state = yield* store.read;
          expect(state.number).toBe(1);
          const key = ConfigurationEntityKey.make({
            kind: "agent",
            identifier: ConfigurationEntityId.make("developer"),
          });
          const agent = initialRevision.changes.find(
            ({ key: candidate }) => candidate.key === key.key,
          );
          expect(agent).toBeDefined();
          if (agent === undefined) return;
          const agentValue = yield* Effect.transposeOption(Option.map(agent.after, decodeObject));
          const change = ConfigurationChange.make({
            key,
            before: agent.after,
            after: Option.map(agentValue, (value) => ({
              ...value,
              harness: Harness.make("claude"),
              model: "claude-sonnet-4-6",
            })),
          });
          const second = yield* store.commit({
            expected: state.number,
            changes: [change],
            ...metadata,
          });
          expect(second.number).toBe(2);
          expect(second.changes[0]?.before).toEqual(agent.after);

          expect((yield* store.list(Option.some(key))).map(({ number }) => number)).toEqual([1, 2]);
          const currentRevision = yield* store.revision(second.number);
          expect(currentRevision).toEqual(Option.some(second));
          const streamed = yield* store.changes(zero).pipe(Stream.take(2), Stream.runCollect);
          expect(streamed.map(({ number }) => number)).toEqual([1, 2]);
          const current = yield* store.read;
          expect(Option.map(current.instance, ({ agents }) => agents[0]?.harness)).toEqual(
            Option.some("claude"),
          );
        }).pipe(Effect.provide(layer)),
    );

    it.effect(
      "permits only one concurrent writer and leaves no revision for invalid references or CEL",
      () =>
        Effect.gen(function* () {
          const store = yield* ConfigurationStore;
          const initialRevision = yield* initialize;

          const loop = initialRevision.changes.find(({ key }) => key.kind === "loop");
          if (loop === undefined) return yield* Effect.die("fixture has no loop");
          const loopValue = yield* Effect.transposeOption(Option.map(loop.after, decodeObject));
          const invalid = ConfigurationChange.make({
            ...loop,
            before: loop.after,
            after: Option.map(loopValue, (value) => ({
              ...value,
              agent: "missing",
            })),
          });
          const failure = yield* store
            .commit({ expected: initialRevision.number, changes: [invalid], ...metadata })
            .pipe(Effect.flip);
          expect(failure._tag).toBe("ConfigurationInvalid");
          const invalidCel = ConfigurationChange.make({
            ...loop,
            before: loop.after,
            after: Option.map(loopValue, (value) => ({
              ...value,
              body: "{{ nonexistent.value }}",
            })),
          });
          const decodedValue2 = yield* store
            .commit({ expected: initialRevision.number, changes: [invalidCel], ...metadata })
            .pipe(Effect.flip);
          expect(decodedValue2._tag).toBe("ConfigurationInvalid");

          expect((yield* store.list(Option.none())).length).toBe(1);
          const results = yield* Effect.forEach(
            [1, 2],
            () =>
              store
                .commit({ expected: initialRevision.number, changes: [], ...metadata })
                .pipe(Effect.result),
            { concurrency: 2 },
          );
          expect(results.filter(Result.isSuccess)).toHaveLength(1);
          expect(results.filter(Result.isFailure).map(({ failure }) => failure._tag)).toEqual([
            "StaleRevision",
          ]);

          expect((yield* store.read).number).toBe(2);
        }).pipe(Effect.provide(layer)),
    );
  });

it.effect(
  "round-trips every entity kind through the folder format and reports errors across files",
  () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* ConfigurationFolder;
      const directory = yield* fs.makeTempDirectoryScoped();
      const root = InstanceDirectory.make(directory);

      const original = yield* migratedFixture(fixtureInstance);
      yield* folder.export(root, original);
      const imported = yield* folder.load(root);
      expect(Equal.equals(imported, original)).toBe(true);
      // A project's labels are in usine.yaml, in the project, next to its lanes.
      const exported = yield* fs.readFileString(`${root}/usine.yaml`);
      expect(exported).toContain(
        "    labels:\n      - name: ready\n      - name: needs/review\n        color: A2EEEF\n        description: Waits for a review\n",
      );
      yield* fs.writeFileString(`${root}/usine.yaml`, `${exported}labels:\n  - name: ready\n`);
      const instanceLabels = yield* folder.load(root).pipe(Effect.flip);
      expect(instanceLabels.problems.map(({ file, message }) => ({ file, message }))).toEqual([
        { file: "usine.yaml", message: INSTANCE_LABELS_MESSAGE },
      ]);
      const withoutLoops = LoadedInstance.make({ ...original, loops: [] });
      yield* folder.export(root, withoutLoops);
      yield* fs.remove(`${root}/projects`, { recursive: true });
      const reloadedInstance = yield* folder.load(root);
      expect(Equal.equals(reloadedInstance, withoutLoops)).toBe(true);
      const [project] = original.config.projects;
      if (project === undefined) return yield* Effect.die("fixture project missing");
      yield* fs.makeDirectory(`${root}/projects/${project.id}`, { recursive: true });
      yield* fs.writeFileString(`${root}/projects/${project.id}/loops`, "not a directory");
      const unreadable = yield* folder.load(root).pipe(Effect.flip);
      expect(unreadable.problems.map(({ file }) => file)).toContain(`projects/${project.id}/loops`);
      yield* fs.writeFileString(`${root}/usine.yaml`, "version: bad\nrepos: wrong\n");
      yield* fs.writeFileString(`${root}/agents/developer.md`, "broken");
      const failure = yield* folder.load(root).pipe(Effect.flip);
      expect(failure.problems.map(({ file }) => file)).toContain("usine.yaml");
      expect(failure.problems.map(({ file }) => file)).toContain("agents/developer.md");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigurationFolder.layer.pipe(
          Layer.provide(testParserLayer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("reads the stored upgrade channel independently of the configuration parser", () =>
  Effect.gen(function* () {
    const store = yield* ConfigurationStore;
    const missing = yield* storedUpgradeChannel.pipe(Effect.flip);
    expect(missing.operation).toBe("read stored upgrade channel");
    const instance = yield* fixture;
    const initial = yield* store.commit({
      expected: zero,
      changes: yield* initialChanges,
      ...metadata,
    });
    const defaultChannel = yield* storedUpgradeChannel;
    expect(defaultChannel).toBe("latest");
    const next = LoadedInstance.make({
      ...instance,
      config: UsineConfig.make({
        ...instance.config,
        settings: Settings.make({ ...instance.config.settings, upgradeChannel: "next" }),
      }),
    });
    yield* store.commit({
      expected: initial.number,
      changes: configurationDiff(configurationEntities(instance), configurationEntities(next)),
      ...metadata,
    });
    const channel = yield* storedUpgradeChannel;
    expect(channel).toBe("next");
  }).pipe(
    Effect.provide(
      sqliteConfigurationLayer.pipe(
        Layer.provide(testParserLayer),
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.live("observes another SQLite connection and preserves history after reopening", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
    const connection = () =>
      sqliteConfigurationLayer.pipe(
        Layer.provide(testParserLayer),
        Layer.provide(SqliteClient.layer({ filename: `${directory}/configuration.sqlite` })),
      );
    const services = yield* Layer.build(connection());
    const first = Context.get(services, ConfigurationStore);

    const imported = yield* first.commit({
      expected: zero,
      changes: yield* initialChanges,
      ...metadata,
    });
    const secondConnectionServices = yield* Layer.build(connection());
    const second = Context.get(secondConnectionServices, ConfigurationStore);
    const watching = yield* first
      .changes(imported.number)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
    const revision = yield* second.commit({ expected: imported.number, changes: [], ...metadata });

    expect((yield* Fiber.join(watching)).map(({ number }) => number)).toEqual([revision.number]);
    const reopenedConnectionServices = yield* Layer.build(connection());
    const reopened = Context.get(reopenedConnectionServices, ConfigurationStore);

    expect((yield* reopened.read).number).toBe(2);

    expect((yield* reopened.list(Option.none())).map(({ number }) => number)).toEqual([1, 2]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("quarantines a stored loop that declares outcome labels and runs the others", () =>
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
    const first = yield* open;
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const nightlyKey = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const imported = yield* initialChanges;
    const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
    yield* first.commit({
      expected: zero,
      changes: [
        ...imported,
        ConfigurationChange.make({
          key: nightlyKey,
          before: Option.none(),
          after: Option.some(nightlyValue),
        }),
      ],
      ...metadata,
    });

    // An earlier version stored `implement` with outcome labels.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const StoredRow = Schema.fromJsonString(
      Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
    );
    const [row] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
    if (row === undefined) return yield* Effect.die("missing loop:implement");
    const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
    const legacy = yield* Schema.encodeEffect(StoredRow)({
      ...entity,
      value: { ...entity.value, outcomeLabels: ["review"] },
    });
    yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(1);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.loops.map(({ name }) => name)).toEqual(["nightly"]);
    expect(
      loaded.instance.value.quarantinedLoops.map(({ file, error }) => [file, error.message]),
    ).toEqual([["loops/implement.md", RETIRED_OUTCOME_LABELS_MESSAGE]]);
    const storedValue = { ...entity.value, outcomeLabels: ["review"] };
    const implementKey = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("implement"),
    });
    const storedEntity = ConfigurationEntity.make({ key: implementKey, value: storedValue });
    expect(quarantinedStoredLoops(loaded.instance.value).map(({ entity }) => entity)).toEqual([
      storedEntity,
    ]);
    const text = yield* formatQuarantinedLoop(storedEntity);
    expect(text).toContain("outcome_labels:\n  - review\n");
    expect(text).toContain("\n---\n");

    // Another change keeps the stored loop, which stays quarantined.
    const limited = yield* Schema.encodeEffect(LoopJson)(
      LoopFile.make({ ...nightly, maxCycles: CycleLimit.make(2) }),
    );
    const limitNightly = ConfigurationChange.make({
      key: nightlyKey,
      before: Option.some(nightlyValue),
      after: Option.some(limited),
    });
    // The configuration that a commit or a replay installs keeps the quarantine.
    const installed = yield* commit(parser, loaded, loaded.number, [limitNightly], metadata);
    assert(Option.isSome(installed.configuration.instance));
    expect(installed.configuration.instance.value.quarantinedLoops).toEqual(
      loaded.instance.value.quarantinedLoops,
    );
    const edited = yield* reopened.commit({
      expected: loaded.number,
      changes: [limitNightly],
      ...metadata,
    });
    expect(edited.number).toBe(2);
    expect(edited.changes.map(({ key }) => key.key)).toEqual(["loop:nightly"]);
    const [kept] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
    expect(kept?.value).toBe(legacy);
    const after = yield* reopened.read;
    assert(Option.isSome(after.instance));
    expect(after.instance.value.quarantinedLoops.map(({ file }) => file)).toEqual([
      "loops/implement.md",
    ]);

    // A change that expects no stored loop is refused: the quarantined loop is stored.
    const added = yield* reopened
      .commit({
        expected: after.number,
        changes: [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.none(),
            after: Option.some(entity.value),
          }),
        ],
        ...metadata,
      })
      .pipe(Effect.flip);
    expect(added._tag).toBe("ConfigurationInvalid");

    // Writing the loop again in the current format changes the stored loop and runs it.
    const rewrite = ConfigurationChange.make({
      key: implementKey,
      before: Option.some(storedValue),
      after: Option.some(entity.value),
    });
    const replaced = yield* commit(parser, after, after.number, [rewrite], metadata);
    assert(Option.isSome(replaced.configuration.instance));
    expect(replaced.configuration.instance.value.quarantinedLoops).toEqual([]);
    expect(replaced.configuration.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    const rewritten = yield* reopened.commit({
      expected: after.number,
      changes: [rewrite],
      ...metadata,
    });
    expect(rewritten.number).toBe(3);
    expect(rewritten.changes).toEqual([
      ConfigurationChange.make({
        key: implementKey,
        before: Option.some(storedValue),
        after: Option.some(entity.value),
      }),
    ]);
    const fixed = yield* reopened.read;
    assert(Option.isSome(fixed.instance));
    expect(fixed.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    expect(fixed.instance.value.quarantinedLoops).toEqual([]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live(
  "reads a stored loop's old stream name and quarantines a loop on an unregistered stream",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
      const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
      const open = (streams: ReadonlyArray<StreamDescriptor>) =>
        Effect.map(
          Layer.build(
            sqliteConfigurationLayer.pipe(
              Layer.provide(
                ConfigParser.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      MarcbachmannCelLayer,
                      StreamCatalog.make(streams),
                      Layer.succeed(EffectRegistry, { specs: [] }),
                    ),
                  ),
                ),
              ),
              Layer.provide(sqlite),
            ),
          ),
          (services) => Context.get(services, ConfigurationStore),
        );
      const first = yield* open(testStreams);
      yield* first.commit({ expected: zero, changes: yield* initialChanges, ...metadata });

      // An earlier version stored `implement` with the old name of its stream.
      const sqlServices = yield* Layer.build(sqlite);
      const sql = Context.get(sqlServices, SqlClient.SqlClient);
      const StoredRow = Schema.fromJsonString(
        Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
      );
      const [row] = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
      if (row === undefined) return yield* Effect.die("missing loop:implement");
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      expect(entity.value.trigger).toMatchObject({ on: "github.issue" });
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, trigger: { ...Object(entity.value.trigger), on: "issue" } },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

      const aliased = yield* (yield* open(testStreams)).read;
      assert(Option.isSome(aliased.instance));
      expect(aliased.instance.value.loops.map(({ name, trigger }) => [name, trigger.on])).toEqual([
        ["implement", "github.issue"],
      ]);
      const encoded = yield* Schema.encodeEffect(LoopJson)(aliased.instance.value.loops[0]!);
      expect(encoded).toMatchObject({ trigger: { on: "github.issue" } });

      const withoutGitHub = yield* (yield* open(
        testStreams.filter(({ name }) => name === "schedule"),
      )).read;
      assert(Option.isSome(withoutGitHub.instance));
      expect(withoutGitHub.instance.value.loops).toEqual([]);
      const [quarantined] = withoutGitHub.instance.value.quarantinedLoops;
      assert(quarantined?._tag === "QuarantinedStoredLoop");
      expect(quarantined.file).toBe("loops/implement.md");
      expect(quarantined.error.details?.map(({ path }) => path)).toEqual([["trigger", "on"]]);
      expect(quarantined.error.message).toContain("Expected a registered stream: schedule");
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live.each([
  {
    stored: "ci.onGreen",
    ci: { fixLoop: "nightly", timeoutSeconds: 60, onGreen: [] },
    message: RETIRED_CI_ON_GREEN_MESSAGE,
  },
  {
    stored: "a CI policy without labels.onGreen",
    ci: { fixLoop: "nightly", timeoutSeconds: 60 },
    message: CI_WITHOUT_GREEN_LABELS_MESSAGE,
  },
])(
  "quarantines a stored loop with $stored and runs the others, with a scheduled CI loop",
  ({ ci, message }) =>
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
      const first = yield* open;
      const imported = yield* initialChanges;
      // A schedule loop with a CI policy can't declare labels, so it needs no labels.onGreen.
      const nightly = yield* parser.parseLoopFile(
        InstancePath.make("loops/nightly.md"),
        "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\nci:\n  fix_loop: nightly\n  timeout_seconds: 60\n---\nCheck the build.\n",
      );
      const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
      yield* first.commit({
        expected: zero,
        changes: [
          ...imported,
          ConfigurationChange.make({
            key: ConfigurationEntityKey.make({
              kind: "loop",
              identifier: ConfigurationEntityId.make("nightly"),
            }),
            before: Option.none(),
            after: Option.some(nightlyValue),
          }),
        ],
        ...metadata,
      });

      // An earlier version stored `implement` with a CI policy in its own format.
      const sqlServices = yield* Layer.build(sqlite);
      const sql = Context.get(sqlServices, SqlClient.SqlClient);
      const StoredRow = Schema.fromJsonString(
        Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
      );
      const [row] = yield* sql<{
        readonly value: string;
      }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:implement'`;
      if (row === undefined) return yield* Effect.die("missing loop:implement");
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, ci: { _tag: "Some", value: ci } },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:implement'`;

      const reopened = yield* open;
      const loaded = yield* reopened.read;
      assert(Option.isSome(loaded.instance));
      expect(loaded.instance.value.loops.map(({ name }) => name)).not.toContain("implement");
      expect(loaded.instance.value.loops.map(({ name }) => name)).toContain("nightly");
      expect(
        loaded.instance.value.quarantinedLoops.map(({ file, error }) => [file, error.message]),
      ).toEqual([["loops/implement.md", message]]);

      const implementKey = ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make("implement"),
      });
      const storedValue = { ...entity.value, ci: { _tag: "Some", value: ci } };
      const text = yield* formatQuarantinedLoop(
        ConfigurationEntity.make({ key: implementKey, value: storedValue }),
      );
      expect(text).toContain("ci:\n  fix_loop: nightly\n  timeout_seconds: 60\n");
      expect(text.includes("  on_green: []\n")).toBe(Object.hasOwn(ci, "onGreen"));

      // A stored value can keep keys that usine ignores, when the configuration was invalid
      // without them. A change states the value as stored.
      const unupgradedValue = { ...storedValue, outcomeLabels: [] };
      const unupgraded = Configuration.make({
        number: loaded.number,
        instance: Option.some(
          LoadedInstance.make({
            ...loaded.instance.value,
            quarantinedLoops: quarantinedStoredLoops(loaded.instance.value).map(({ file, error }) =>
              QuarantinedStoredLoop.make({
                file,
                error,
                entity: ConfigurationEntity.make({ key: implementKey, value: unupgradedValue }),
              }),
            ),
          }),
        ),
      });
      const accepted = yield* commit(
        parser,
        unupgraded,
        loaded.number,
        [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.some(unupgradedValue),
            after: Option.some(entity.value),
          }),
        ],
        metadata,
      );
      expect(accepted.revision.changes.map(({ key }) => key.key)).toEqual(["loop:implement"]);

      // Writing the loop again changes the stored loop.
      const rewritten = yield* reopened.commit({
        expected: loaded.number,
        changes: [
          ConfigurationChange.make({
            key: implementKey,
            before: Option.some(storedValue),
            after: Option.some(entity.value),
          }),
        ],
        ...metadata,
      });
      expect(rewritten.changes.map(({ key, before }) => [key.key, before])).toEqual([
        ["loop:implement", Option.some(storedValue)],
      ]);
      const fixed = yield* reopened.read;
      assert(Option.isSome(fixed.instance));
      expect(fixed.instance.value.loops.map(({ name }) => name)).toContain("implement");
      expect(fixed.instance.value.quarantinedLoops).toEqual([]);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("runs every stored loop that an earlier version wrote with empty outcome labels", () =>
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
    const first = yield* open;
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const imported = yield* initialChanges;
    const nightlyValue = yield* Schema.encodeEffect(LoopJson)(nightly);
    yield* first.commit({
      expected: zero,
      changes: [
        ...imported,
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "loop",
            identifier: ConfigurationEntityId.make("nightly"),
          }),
          before: Option.none(),
          after: Option.some(nightlyValue),
        }),
      ],
      ...metadata,
    });

    // The earlier encoder wrote `outcomeLabels: []` for every loop without outcome labels.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const StoredRow = Schema.fromJsonString(
      Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
    );
    const rows = yield* sql<{
      readonly key: string;
      readonly value: string;
    }>`SELECT key, value FROM usine_configuration_entities WHERE key LIKE 'loop:%'`;
    expect(rows.map(({ key }) => key).sort()).toEqual(["loop:implement", "loop:nightly"]);
    for (const row of rows) {
      const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
      const legacy = yield* Schema.encodeEffect(StoredRow)({
        ...entity,
        value: { ...entity.value, outcomeLabels: [] },
      });
      yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = ${row.key}`;
    }

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.loops.map(({ name }) => name).sort()).toEqual([
      "implement",
      "nightly",
    ]);
    expect(loaded.instance.value.quarantinedLoops).toEqual([]);
    const upgrade = yield* reopened.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.message).toEqual(
      Option.some("Removed empty outcome_labels, which usine ignores"),
    );
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "loop:implement",
      "loop:nightly",
    ]);
    const stored = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities`;
    expect(stored.filter(({ value }) => value.includes("outcomeLabels"))).toEqual([]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.effect("shows a stored loop with outcome labels as its stored JSON in History", () =>
  Effect.gen(function* () {
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const value = yield* Schema.encodeEffect(LoopJson)(nightly);
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(value);
    const key = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const legacy = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"] },
    });

    const refused = yield* formatConfigurationEntity(legacy).pipe(Effect.flip);
    expect(refused._tag).toBe("ConfigurationInvalid");
    const shown = yield* formatRevisionEntity(legacy);
    expect(shown).toBe(writeYaml(legacy.value));
    expect(shown).toContain("outcomeLabels:\n  - passed\n");

    const current = ConfigurationEntity.make({ key, value });
    const currentShown = yield* formatRevisionEntity(current);
    const currentFormatted = yield* formatConfigurationEntity(current);
    expect(currentShown).toBe(currentFormatted);

    const earlier = ConfigurationEntity.make({ key, value: { ...fields, outcomeLabels: [] } });
    const earlierShown = yield* formatRevisionEntity(earlier);
    expect(earlierShown).toBe(currentFormatted);
    expect(earlierShown).not.toContain("outcome_labels");
  }),
);

it.effect("shows a quarantined loop whose fields don't decode as its stored JSON", () =>
  Effect.gen(function* () {
    const nightly = yield* parser.parseLoopFile(
      InstancePath.make("loops/nightly.md"),
      "---\ntrigger: { on: schedule, cron: '0 3 * * *', if: 'true' }\nagent: developer\n---\nCheck the build.\n",
    );
    const value = yield* Schema.encodeEffect(LoopJson)(nightly);
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(value);
    const key = ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("nightly"),
    });
    const quarantined = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"] },
    });
    const formatted = yield* formatQuarantinedLoop(quarantined);
    expect(formatted).toContain("outcome_labels:\n  - passed\n");
    expect(formatted.startsWith("---\n")).toBe(true);

    const undecodable = ConfigurationEntity.make({
      key,
      value: { ...fields, outcomeLabels: ["passed"], maxCycles: "many" },
    });
    const shown = yield* formatQuarantinedLoop(undecodable);
    expect(shown).toBe(writeYaml(undecodable.value));
    expect(shown).toContain("maxCycles: many\n");
  }),
);

const EntityRow = ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString);
const RevisionRow = ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString);

/** Adds the coordinator and parent keys that earlier versions stored to an agent or settings value. */
const withRemovedKeys = (key: ConfigurationEntityKey, value: Schema.Json): Schema.Json => {
  const fields = Schema.decodeUnknownOption(Schema.JsonObject)(value);
  if (Option.isNone(fields)) return value;
  if (key.kind === "agent")
    return {
      ...fields.value,
      parentModel: { _tag: "Some", value: "openai-codex/gpt-5.6-terra" },
      parentEffort: { _tag: "None" },
      coordinator: "session",
    };
  const settings = Schema.decodeUnknownOption(Schema.JsonObject)(fields.value.settings);
  if (key.kind !== "settings" || Option.isNone(settings)) return value;
  return {
    ...fields.value,
    settings: {
      ...settings.value,
      coordinator: "events",
      parent_model: "openai-codex/gpt-5.6-terra",
      parent_effort: "low",
    },
  };
};

it.live("loads stored agents and settings that keep the removed coordinator and parent keys", () =>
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
    const store = yield* open;
    const changes = yield* initialChanges;
    yield* store.commit({ expected: zero, changes, ...metadata });

    // Rewrites the stored values and revision 1 as an earlier version wrote them.
    const sqlServices = yield* Layer.build(sqlite);
    const sql = Context.get(sqlServices, SqlClient.SqlClient);
    const rows = yield* sql<{
      readonly key: string;
      readonly value: string;
    }>`SELECT key, value FROM usine_configuration_entities`;
    for (const row of rows) {
      const entity = yield* Schema.decodeEffect(EntityRow)(row.value);
      const value = yield* Schema.encodeEffect(EntityRow)(
        ConfigurationEntity.make({
          key: entity.key,
          value: withRemovedKeys(entity.key, entity.value),
        }),
      );
      yield* sql`UPDATE usine_configuration_entities SET value = ${value} WHERE key = ${row.key}`;
    }
    const [first] = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_revisions WHERE number = 1`;
    if (first === undefined) return yield* Effect.die("missing revision 1");
    const imported = yield* Schema.decodeEffect(RevisionRow)(first.value);
    const legacy = yield* Schema.encodeEffect(RevisionRow)(
      ConfigurationRevision.make({
        ...imported,
        changes: imported.changes.map((change) =>
          ConfigurationChange.make({
            ...change,
            after: Option.map(change.after, (value) => withRemovedKeys(change.key, value)),
          }),
        ),
      }),
    );
    yield* sql`UPDATE usine_configuration_revisions SET value = ${legacy} WHERE number = 1`;

    const reopened = yield* open;
    const loaded = yield* reopened.read;
    expect(loaded.number).toBe(2);
    assert(Option.isSome(loaded.instance));
    expect(loaded.instance.value.agents.map(({ name }) => name)).toEqual(["developer"]);
    expect(loaded.instance.value.loops.map(({ name }) => name)).toEqual(["implement"]);
    const upgrade = yield* reopened.revision(ConfigurationRevisionNumber.make(2));
    assert(Option.isSome(upgrade));
    expect(upgrade.value.message).toEqual(
      Option.some("Removed coordinator, parent_model, and parent_effort, which usine ignores"),
    );
    expect(upgrade.value.changes.map(({ key }) => key.key).sort()).toEqual([
      "agent:developer",
      "settings:instance",
    ]);
    const stored = yield* sql<{
      readonly value: string;
    }>`SELECT value FROM usine_configuration_entities`;
    expect(stored.filter(({ value }) => /coordinator|parent/u.test(value))).toEqual([]);

    // Revert and the revision stream replay the history that still holds the keys.
    let replayed = Configuration.empty;
    for (const revision of yield* reopened.list(Option.none()))
      replayed = (yield* replay(parser, replayed, replayed.number, revision.changes, revision))
        .configuration;
    expect(replayed.number).toBe(2);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

const extraRepository = ConfigurationChange.make({
  key: ConfigurationEntityKey.make({
    kind: "repository",
    identifier: ConfigurationEntityId.make("acme/extra"),
  }),
  before: Option.none(),
  after: Option.some({ name: "acme/extra" }),
});
/**
 * Changes worker `fallback` in `configuration` from its stored value to kind `kind`, or removes it
 * when `kind` is none.
 */
const fallbackChange = (configuration: Configuration, kind: Option.Option<string>) =>
  Effect.gen(function* () {
    assert(Option.isSome(configuration.instance));
    const stored = configurationEntities(configuration.instance.value).find(
      ({ key }) => key.key === "worker:fallback",
    );
    if (stored === undefined) return yield* Effect.die("missing worker:fallback");
    return ConfigurationChange.make({
      key: stored.key,
      before: Option.some(stored.value),
      after: Option.map(kind, (value) => ({ name: "fallback", kind: value })),
    });
  });
const exeDevRefusal = {
  file: "worker:fallback",
  message: `Worker "fallback" has kind exe.dev, which this version of usine doesn't run. Remove the worker or give it another kind.`,
};

/**
 * Opens a SQLite store in a scoped temporary directory and commits the fixture. It then writes
 * revision 2, which sets worker `fallback` to kind exe.dev, as releases before the store refused
 * exe.dev workers saved it.
 */
const exeDevWorkerStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sqliteTempDirectory() });
  const sqlite = SqliteClient.layer({ filename: `${directory}/configuration.sqlite` });
  const services = yield* Layer.build(
    sqliteConfigurationLayer.pipe(Layer.provide(testParserLayer), Layer.provideMerge(sqlite)),
  );
  const store = Context.get(services, ConfigurationStore);
  const sql = Context.get(services, SqlClient.SqlClient);
  yield* store.commit({ expected: zero, changes: yield* initialChanges, ...metadata });
  const current = yield* store.read;
  const toExeDev = yield* fallbackChange(current, Option.some("exe.dev"));
  const { configuration, revision } = yield* replay(
    parser,
    current,
    current.number,
    [toExeDev],
    metadata,
  );
  assert(Option.isSome(configuration.instance));
  const exeDev = configurationEntities(configuration.instance.value).find(
    ({ key }) => key.key === "worker:fallback",
  );
  if (exeDev === undefined) return yield* Effect.die("missing worker:fallback");
  const value = yield* Schema.encodeEffect(
    ConfigurationRevision.pipe(Schema.toCodecJson, Schema.fromJsonString),
  )(revision);
  yield* sql`INSERT INTO usine_configuration_revisions (number, value) VALUES (${revision.number}, ${value})`;
  const entity = yield* Schema.encodeEffect(
    ConfigurationEntity.pipe(Schema.toCodecJson, Schema.fromJsonString),
  )(exeDev);
  yield* sql`UPDATE usine_configuration_entities SET value = ${entity} WHERE key = 'worker:fallback'`;
  const revisions = Effect.map(
    sql<{
      readonly number: number;
    }>`SELECT number FROM usine_configuration_revisions ORDER BY number`,
    (rows) => rows.map(({ number }) => number),
  );
  return { store, revisions };
});

it.live("reads a stored exe.dev worker and refuses other saves until it is removed", () =>
  Effect.gen(function* () {
    const { store, revisions } = yield* exeDevWorkerStore;
    const stored = yield* store.read;
    expect(stored.number).toBe(2);
    assert(Option.isSome(stored.instance));
    expect(stored.instance.value.config.workers.map(({ name, kind }) => `${name}:${kind}`)).toEqual(
      ["local:local", "fallback:exe.dev"],
    );

    const refused = yield* store
      .commit({
        expected: stored.number,
        changes: [extraRepository],
        ...metadata,
      })
      .pipe(Effect.flip);
    assert(refused._tag === "ConfigurationInvalid", refused._tag);
    expect(refused.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      exeDevRefusal,
    ]);
    const kept = yield* revisions;
    expect(kept).toEqual([1, 2]);

    for (const kind of [Option.none(), Option.some("local")]) {
      const fresh = yield* exeDevWorkerStore;
      const change = yield* fallbackChange(stored, kind);
      const committed = yield* fresh.store.commit({
        expected: stored.number,
        changes: [change],
        ...metadata,
      });
      expect(committed.number).toBe(3);
      const saved = yield* fresh.store.read;
      assert(Option.isSome(saved.instance));
      expect(
        saved.instance.value.config.workers.map(({ name, kind }) => `${name}:${kind}`),
      ).toEqual(Option.isSome(kind) ? ["local:local", "fallback:local"] : ["local:local"]);
    }
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

it.live("reverts a revision over a history that holds an exe.dev worker", () =>
  Effect.gen(function* () {
    const { store, revisions } = yield* exeDevWorkerStore;
    const revertOf = (number: number) =>
      Effect.gen(function* () {
        const current = yield* store.read;
        const target = yield* store.revision(ConfigurationRevisionNumber.make(number));
        assert(Option.isSome(target));
        const history = yield* store.list(Option.none());
        const changes = yield* revertConfiguration(parser, target.value, history, current);
        return yield* store.commit({ expected: current.number, changes, ...metadata });
      });
    const seeded = yield* store.read;
    const toLocal = yield* fallbackChange(seeded, Option.some("local"));
    yield* store.commit({ expected: seeded.number, changes: [toLocal], ...metadata });
    yield* store.commit({
      expected: ConfigurationRevisionNumber.make(3),
      changes: [extraRepository],
      ...metadata,
    });

    // Reverting revision 4 replays revision 2, which holds the exe.dev worker.
    const reverted = yield* revertOf(4);
    expect(reverted.number).toBe(5);
    const current = yield* store.read;
    assert(Option.isSome(current.instance));
    expect(current.instance.value.config.repos.map(({ name }) => name)).not.toContain("acme/extra");

    // Reverting revision 3 would bring the exe.dev worker back.
    const refused = yield* revertOf(3).pipe(Effect.flip);
    assert(refused._tag === "ConfigurationInvalid", refused._tag);
    expect(refused.problems.map(({ file, message }) => ({ file, message }))).toEqual([
      exeDevRefusal,
    ]);
    const written = yield* revisions;
    expect(written).toEqual([1, 2, 3, 4, 5]);
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);
