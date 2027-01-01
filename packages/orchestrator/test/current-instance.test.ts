import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { AgentName } from "@usine/core/agent";
import { InstanceDirectory } from "@usine/core/instance";
import { WorkerName } from "@usine/core/worker";
import { LoopName } from "@usine/core/loop";
import { SecretId } from "@usine/plugin/host";
import { Executor, WorkerCapabilityError, fullPreflight } from "@usine/executor";
import {
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  ConfigurationStore,
  configurationEntities,
} from "@usine/config/configuration";
import { ConfigFileError, FactoryConfigError, InstancePath } from "@usine/config/file";
import { LoadedInstance } from "@usine/config/instance";
import { SecretVariable } from "@usine/config/plugin";
import { InstanceFolder } from "@usine/config/instance-folder";
import { QuarantinedStoredLoop } from "@usine/config/loop";
import { ConfigParser, RETIRED_OUTCOME_LABELS_MESSAGE } from "@usine/config/parser";
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Queue,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { instanceModelRoute } from "../src/model-route.ts";
import { fakeMachine } from "../../executor/test/ssh/support.ts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { reloadRefusal } from "../src/operator/http.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { testAppLayer } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { schedulerTestLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";

const usineYaml = (maxConcurrentAttempts = 1) => `version: 2
repos:
  - name: basaltbytes/usine
projects:
  - id: usine
    name: usine
    repositories: [basaltbytes/usine]
    labels:
      - name: ready
workers:
  - name: local
    kind: local
    max_concurrent_attempts: ${maxConcurrentAttempts}
  - name: spare
    kind: local
    max_concurrent_attempts: 1
`;

const agentFile = (model: string, harness = "codex", persona = "Implement the issue.") => `---
harness: ${harness}
model: ${model}
options: { effort: high }
---
${persona}
`;

const loopFile = (agent: string) => `---
trigger:
  on: github.issue
  if: item.labels.nodes.exists(label, label.name == "ready")
agent: ${agent}
step: implement
---
Implement issue #{{ item.number }}.
`;

const initialFiles = [
  ["usine.yaml", usineYaml()],
  ["agents/developer.md", agentFile("gpt-5.6-sol")],
  ["projects/usine/loops/start-dev.md", loopFile("developer")],
] as const;

/** Runs `test` against a reloadable instance in a new folder with `initialFiles`. */
const withFolder = <A, E>(
  test: (
    root: InstanceDirectory,
  ) => Effect.Effect<A, E, CurrentInstance | FileSystem.FileSystem | Path.Path>,
  files: ReadonlyArray<readonly [string, string]> = initialFiles,
) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "usine-reload-",
    });
    const root = InstanceDirectory.make(directory);
    yield* writeInstanceFiles(root, files);
    return yield* test(root).pipe(Effect.provide(reloadableInstanceLayer(root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const warningsIn = (messages: Array<unknown>) =>
  Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") messages.push(Array.isArray(message) ? message[0] : message);
  });

const unused = () => Effect.die("unused");

/**
 * Starts the Worker scheduler with an executor whose preflight records `worker: harness/model` for
 * each brain and fails on a `claude` brain.
 */
const startWorkers = (preflighted: Array<string>) =>
  Effect.gen(function* () {
    const { config, agents } = yield* (yield* CurrentInstance).get;
    const executor = Layer.succeed(Executor)({
      kind: "local",
      recover: unused,
      isLive: unused,
      outcome: unused,
      prepare: unused,
      maxReattachMinutes: unused,
      cancel: unused,
      intervene: unused,
      sweep: Effect.void,
      preflight: (worker, brains) =>
        Effect.gen(function* () {
          preflighted.push(...brains.map(({ harness, model }) => `${worker}: ${harness}/${model}`));
          if (brains.some(({ harness }) => harness === "claude"))
            return yield* WorkerCapabilityError.make({
              worker,
              capability: "harness-login",
              message: "Claude Code is not logged in.",
              cause: "claude auth status: logged out",
            });
          return fullPreflight;
        }),
    });
    yield* Layer.build(
      stepExecutorLayer(
        config,
        agents.map(({ agent }) => agent.brain),
      ).pipe(
        Layer.provide(schedulerTestLayer),
        Layer.provide(executor),
        Layer.provide(testAppLayer),
      ),
    ).pipe(Effect.flatMap(startupChecked));
  });

describe("CurrentInstance", () => {
  it.live("reports the Loops, Agents, and labels a reload added or changed", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const bus = yield* ChangeBus;
        const before = (yield* bus.open).revision;
        const instances = yield* CurrentInstance;
        yield* writeInstanceFiles(root, [
          [
            "usine.yaml",
            usineYaml().replace(
              "      - name: ready\n",
              "      - name: ready\n      - name: triage\n",
            ),
          ],
          ["agents/developer.md", agentFile("gpt-5.7-sol")],
          ["projects/usine/loops/triage.md", loopFile("developer")],
        ]);
        const report = yield* instances.reload;
        const journal = yield* bus.open;
        assert.strictEqual(journal.revision, before + 1);
        assert(
          journal.history
            .at(-1)
            ?.changes.some(
              ({ audience, target }) =>
                audience._tag === "Readers" && target.kind === "configuration",
            ),
        );
        assert.deepStrictEqual(report.loops, {
          added: [LoopName.make("usine/triage")],
          removed: [],
          changed: [],
        });
        assert.deepStrictEqual(report.agents, {
          added: [],
          removed: [],
          changed: [AgentName.make("developer")],
        });
        assert.deepStrictEqual(report.labels, {
          added: [GitHubLabelName.make("triage")],
          removed: [],
          changed: [],
        });
        assert.isFalse(report.settingsChanged);
        const current = yield* instances.get;
        assert.deepStrictEqual(
          current.loops.map(({ name }) => name),
          ["usine/start-dev", "usine/triage"],
        );
        assert.strictEqual(current.agents[0]?.model, "gpt-5.7-sol");
      }).pipe(Effect.scoped),
    ).pipe(Effect.provide(changeBusLayer), Effect.scoped),
  );

  it.live("keeps the running instance when the configuration store cannot be read", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const running = yield* instances.get;
        const warnings: Array<unknown> = [];
        yield* writeInstanceFiles(root, [
          ["usine.yaml", "version: 1\nrepos: [}\n"],
          ["agents/developer.md", agentFile("gpt-5.7-sol")],
        ]);
        const failure = yield* instances.reload.pipe(
          Effect.flip,
          Effect.withLogger(warningsIn(warnings)),
        );
        assert(failure._tag === "FactoryConfigError", failure._tag);
        assert.strictEqual(failure.file, ".usine/runtime.sqlite");
        assert.include(warnings, "Could not re-read the configuration store");
        const currentInstance = yield* instances.get;
        assert.strictEqual(currentInstance, running);
        const refusal = reloadRefusal(failure);
        assert(refusal.code === "configuration.load_failed", refusal.code);
        assert.strictEqual(refusal.data.detail, failure.message);
        assert.include(refusal.message, failure.message);
        const uninitialized = reloadRefusal(
          FactoryConfigError.make({
            file: failure.file,
            stage: failure.stage,
            message: "The configuration store has not been initialized",
          }),
        );
        assert.notStrictEqual(uninitialized.message, refusal.message);
      }),
    ),
  );

  it.live("rejects tracing and auth changes while accepting settings changes independently", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        yield* startWorkers([]);
        const running = yield* instances.get;
        yield* writeInstanceFiles(root, [
          [
            "usine.yaml",
            `${usineYaml(2)}settings:\n  ci_poll_interval: 30\ntracing:\n  otlp_url: http://localhost:4318/v1/traces\nauth:\n  origins: [https://client.example]\n`,
          ],
        ]);
        const failure = yield* Effect.flip(instances.reload);
        assert(failure._tag === "RestartRequiredError", failure._tag);
        assert.deepStrictEqual(failure.fields, ["tracing", "auth"]);
        assert.include(failure.message, "the tracing block changed; the auth block changed");
        const currentInstance = yield* instances.get;
        assert.strictEqual(currentInstance, running);
      }).pipe(Effect.scoped),
    ),
  );

  it.live("rejects a GitHub identity change while Workers run", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        yield* startWorkers([]);
        const running = yield* instances.get;
        yield* writeInstanceFiles(root, [
          ["usine.yaml", `${usineYaml()}github:\n  identity: personal\n`],
        ]);
        const failure = yield* Effect.flip(instances.reload);
        assert(failure._tag === "RestartRequiredError", failure._tag);
        assert.deepStrictEqual(failure.fields, ["github"]);
        assert.include(failure.message, "the github block changed");
        const current = yield* instances.get;
        assert.strictEqual(current, running);
      }).pipe(Effect.scoped),
    ),
  );

  it.live("applies a GitHub identity change before Workers start, as in setup mode", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        yield* writeInstanceFiles(root, [
          ["usine.yaml", `${usineYaml()}github:\n  identity: personal\n`],
        ]);
        yield* instances.reload;
        assert.strictEqual((yield* instances.get).config.github.identity, "personal");
      }),
    ),
  );

  it.live(
    "requires a restart to add, remove, or repackage a plugin, but not to change its entry",
    () => {
      const entry = (name: string, pkg: string, project: string, variable: string) =>
        `  ${name}:\n    package: ${pkg}\n    secrets:\n      token: ${variable}\n    project: ${project}\n`;
      const tickets = entry("tickets", "usine-plugin-tickets", "api", "TICKETS_TOKEN");
      const withPlugins = (...entries: ReadonlyArray<string>) =>
        `${usineYaml()}plugins:\n${entries.join("")}`;
      return withFolder(
        (root) =>
          Effect.gen(function* () {
            const instances = yield* CurrentInstance;
            const running = yield* instances.get;
            /** Reloads `yaml` and returns the refusal's blocks, fields, and message. */
            const refusal = (yaml: string) =>
              Effect.gen(function* () {
                yield* writeInstanceFiles(root, [["usine.yaml", yaml]]);
                const failure = yield* Effect.flip(instances.reload);
                assert(failure._tag === "RestartRequiredError", failure._tag);
                const current = yield* instances.get;
                assert.strictEqual(current, running);
                return { blocks: failure.blocks, fields: failure.fields, message: failure.message };
              });

            const added = yield* refusal(
              withPlugins(tickets, entry("alerts", "usine-plugin-alerts", "ops", "ALERTS_TOKEN")),
            );
            assert.deepStrictEqual(added.blocks, ["plugins"]);
            assert.deepStrictEqual(added.fields, ["plugins.alerts.package"]);
            assert.include(added.message, "the plugin alerts was added");

            const removed = yield* refusal(`${usineYaml()}plugins: {}\n`);
            assert.deepStrictEqual(removed.blocks, ["plugins"]);
            assert.deepStrictEqual(removed.fields, ["plugins.tickets.package"]);
            assert.include(removed.message, "the plugin tickets was removed");

            const repackaged = yield* refusal(
              withPlugins(entry("tickets", "usine-plugin-tickets-next", "api", "TICKETS_TOKEN")),
            );
            assert.deepStrictEqual(repackaged.blocks, ["plugins"]);
            assert.deepStrictEqual(repackaged.fields, ["plugins.tickets.package"]);
            assert.include(repackaged.message, "the package of the plugin tickets changed");

            // A change of the entry's settings and secrets applies on reload.
            yield* writeInstanceFiles(root, [
              [
                "usine.yaml",
                withPlugins(entry("tickets", "usine-plugin-tickets", "web", "TICKETS_TOKEN_NEXT")),
              ],
            ]);
            yield* instances.reload;
            const { plugins } = (yield* instances.get).config;
            assert.deepStrictEqual(
              Object.entries(plugins).map(([name, { settings, secrets }]) => ({
                name,
                settings,
                secrets,
              })),
              [
                {
                  name: "tickets",
                  settings: { project: "web" },
                  secrets: { [SecretId.make("token")]: SecretVariable.make("TICKETS_TOKEN_NEXT") },
                },
              ],
            );
          }),
        [["usine.yaml", withPlugins(tickets)], ...initialFiles.slice(1)],
      );
    },
  );

  it.live("preflights on every Worker only the brains a reload adds", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        const preflighted: Array<string> = [];
        yield* startWorkers(preflighted);
        preflighted.length = 0;

        yield* writeInstanceFiles(root, [
          ["agents/developer.md", agentFile("gpt-5.6-sol", "codex", "Implement and test it.")],
          ["projects/usine/loops/triage.md", loopFile("developer")],
        ]);
        const sameBrains = yield* instances.reload;
        assert.deepStrictEqual(sameBrains.agents.changed, [AgentName.make("developer")]);
        assert.deepStrictEqual(preflighted, [], "a reload that keeps every brain preflights none");

        yield* writeInstanceFiles(root, [["agents/developer.md", agentFile("gpt-5.7-sol")]]);
        yield* instances.reload;
        assert.sameMembers(preflighted, ["local: codex/gpt-5.7-sol", "spare: codex/gpt-5.7-sol"]);
        assert.strictEqual((yield* instances.get).agents[0]?.model, "gpt-5.7-sol");
      }).pipe(Effect.scoped),
    ),
  );

  it.live("refuses a reload whose new Agent fails Worker preflight and keeps the roster", () =>
    withFolder((root) =>
      Effect.gen(function* () {
        const instances = yield* CurrentInstance;
        yield* startWorkers([]);
        const running = yield* instances.get;
        yield* writeInstanceFiles(root, [
          ["agents/reviewer.md", agentFile("claude-fable-5-1", "claude")],
          ["projects/usine/loops/review.md", loopFile("reviewer")],
        ]);
        const failure = yield* Effect.flip(instances.reload);
        assert(failure._tag === "ReloadPreflightError", failure._tag);
        assert.deepStrictEqual(failure.agents, [AgentName.make("reviewer")]);
        assert.include(failure.message, "Claude Code is not logged in");
        assert.include(failure.message, "The running configuration is unchanged");
        const currentInstance = yield* instances.get;
        assert.strictEqual(currentInstance, running);
      }).pipe(Effect.scoped),
    ),
  );
});

it.live(
  "keeps a quarantined stored loop through revisions from another connection until one rewrites it",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "usine-replay-",
      });
      const root = InstanceDirectory.make(directory);
      yield* writeInstanceFiles(root, initialFiles);
      const parser = ConfigParser.layer.pipe(Layer.provide(schedulerTestLayer));
      const loaded = yield* InstanceFolder.use((folder) => folder.load(root)).pipe(
        Effect.provide(InstanceFolder.layer.pipe(Layer.provide(parser))),
      );
      const startDev = configurationEntities(loaded).find(
        ({ key }) => key.key === "loop:usine/start-dev",
      );
      assert(startDev !== undefined);
      const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(startDev.value);
      const ghost = ConfigurationEntity.make({
        key: ConfigurationEntityKey.make({
          kind: "loop",
          identifier: ConfigurationEntityId.make("usine/ghost"),
        }),
        value: { ...fields, name: "usine/ghost", outcomeLabels: ["review"] },
      });
      const initial = LoadedInstance.make({
        ...loaded,
        quarantinedLoops: [
          QuarantinedStoredLoop.make({
            file: InstancePath.make("projects/usine/loops/ghost.md"),
            error: ConfigFileError.make({
              file: InstancePath.make("projects/usine/loops/ghost.md"),
              stage: "schema",
              expression: Option.none(),
              message: RETIRED_OUTCOME_LABELS_MESSAGE,
              details: [],
            }),
            entity: ghost,
          }),
        ],
      });
      const revisions = yield* Queue.unbounded<ConfigurationRevision>();
      const unused = () => Effect.die("unused store operation");
      const time = yield* DateTime.now;
      const revision = (number: number, change: ConfigurationChange) =>
        ConfigurationRevision.make({
          number: ConfigurationRevisionNumber.make(number),
          actor: Option.none(),
          time,
          message: Option.none(),
          changes: [change],
        });
      const services = yield* Layer.build(
        CurrentInstance.layer(root, initial, ConfigurationRevisionNumber.make(1)).pipe(
          Layer.provide(
            Layer.succeed(ConfigurationStore)({
              read: unused(),
              list: unused,
              revision: unused,
              commit: unused,
              changes: () => Stream.fromQueue(revisions),
            }),
          ),
          Layer.provide(parser),
        ),
      );
      const instances = Context.get(services, CurrentInstance);
      const next = (done: (instance: LoadedInstance) => boolean) =>
        instances.changes.pipe(
          Stream.filter(done),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );

      // A revision that changes another loop keeps the quarantine.
      yield* Queue.offer(
        revisions,
        revision(
          2,
          ConfigurationChange.make({
            key: startDev.key,
            before: Option.some(startDev.value),
            after: Option.some({ ...fields, body: "Work on issue #{{ item.number }}." }),
          }),
        ),
      );
      const edited = yield* next(({ loops }) =>
        loops.some(({ name, body }) => name === "usine/start-dev" && body.startsWith("Work")),
      );
      assert.deepStrictEqual(edited.quarantinedLoops, initial.quarantinedLoops);

      // A revision that rewrites the quarantined loop runs it.
      yield* Queue.offer(
        revisions,
        revision(
          3,
          ConfigurationChange.make({
            key: ghost.key,
            before: Option.some(ghost.value),
            after: Option.some({ ...fields, name: "usine/ghost" }),
          }),
        ),
      );
      const rewritten = yield* next(({ loops }) =>
        loops.some(({ name }) => name === "usine/ghost"),
      );
      assert.deepStrictEqual(rewritten.quarantinedLoops, []);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds"), Effect.provide(NodeServices.layer)),
);

const gatewayWorkers = `version: 2
repos: [{ name: basaltbytes/usine }]
projects: [{ id: usine, name: usine, repositories: [basaltbytes/usine] }]
workers:
  - name: first
    kind: ssh
    destination: worker-one
    root: /srv/usine
    gateway:
      domain: gw.test
      destination: usine-gateway
      admin_token_env: FIRST_GATEWAY_TOKEN
  - name: second
    kind: ssh
    destination: worker-two
    root: /srv/usine
    gateway:
      domain: other.test
      destination: other-gateway
      admin_token_env: SECOND_GATEWAY_TOKEN
`;

it.effect("retries opening the selected gateway after a cached setup failure", () => {
  const machine = fakeMachine();
  const env: Record<string, string> = {};
  return withFolder(
    () =>
      Effect.gen(function* () {
        const startup = yield* (yield* CurrentInstance).get;
        const route = yield* instanceModelRoute(startup, WorkerName.make("coordinator-test"));
        assert.strictEqual(route.kind, "gateway");
        const open = route.open;
        const first = yield* open.pipe(Effect.flip);
        assert.include(first.message, "Set FIRST_GATEWAY_TOKEN");
        assert.notInclude(first.message, "SECOND_GATEWAY_TOKEN");
        env.FIRST_GATEWAY_TOKEN = "configured";
        const cached = yield* open.pipe(Effect.flip);
        assert.strictEqual(cached.message, first.message);
        yield* TestClock.adjust("6 seconds");
        const retried = yield* open.pipe(Effect.flip);
        assert.notInclude(retried.message, "Set FIRST_GATEWAY_TOKEN");
        assert.include(retried.message, "model route");
        assert(machine.state.forwards.every(({ live }) => !live));
      }).pipe(
        Effect.scoped,
        Effect.provide([machine.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))]),
      ),
    [["usine.yaml", gatewayWorkers], ...initialFiles.filter(([file]) => file !== "usine.yaml")],
  );
});
