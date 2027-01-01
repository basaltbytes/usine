import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog } from "@usine/agents/harness";
import type { ConfigurationView } from "@usine/api/configuration";
import { PermissionGrant, ProjectScope, RequestPermissions } from "@usine/core/access";
import { type BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { ModelProviderId } from "@usine/core/agent/provider";
import { InstanceDirectory } from "@usine/core/instance";
import { ProjectId } from "@usine/core/project";
import { WorkerName } from "@usine/core/worker";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { Executor, ExecutorOperationError, fullPreflight, HarnessProgress } from "@usine/executor";
import { Context, Effect, FileSystem, Layer, Option } from "effect";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OperatorConfiguration } from "../src/operator/configuration/configuration.ts";
import { configurationSummary } from "../src/operator/configuration/projection.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { testAppLayer } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { cycleFailuresLayer, schedulerTestLayer, sourceReportsLayer } from "./support/sources.ts";
import { startupChecked } from "./support/startup-checks.ts";

const claude = Harness.make("claude");
const codex = Harness.make("codex");
const opencode = Harness.make("opencode");
const local = WorkerName.make("local");
const spare = WorkerName.make("spare");

const list = (harness: Harness, provider: string, ...models: ReadonlyArray<string>) =>
  HarnessModels.make({
    harness,
    provider: ModelProviderId.make(provider),
    models: models.map((model) => ModelId.make(model)),
  });

/** Returns an agent file whose `brain` is `<harness> <model>`, with a `decision` model if given. */
const agentFile = (brain: string, decision?: string) => {
  const [harness = "", model = ""] = brain.split(" ");
  return `---
harness: ${harness}
model: ${model}
options: { effort: high }
${decision === undefined ? "" : `decision:\n  model: ${decision}\n  options: { effort: low }\n`}---
Implement the issue.
`;
};

const configurationFile = (paused: ReadonlyArray<WorkerName> = []) => `version: 2
repos:
  - name: basaltbytes/usine
projects:
  - id: usine
    name: usine
    repositories: [basaltbytes/usine]
workers:
${[local, spare]
  .map(
    (name) => `  - name: ${name}
    kind: local
    max_concurrent_attempts: 1
    paused: ${String(paused.includes(name))}
`,
  )
  .join("")}`;

const loopFile = `---
trigger:
  on: github.issue
  if: "true"
agent: developer
step: implement
---
Implement the issue.
`;

const unusedControls = Layer.succeed(LoopControl)({
  awaitUnpaused: () => Effect.die("unused"),
  isPaused: () => Effect.die("unused"),
  pause: () => Effect.die("unused"),
  unpause: () => Effect.die("unused"),
  states: Effect.succeed([]),
});

const shown = (view: ConfigurationView) =>
  view.agents.flatMap(({ name, modelWarnings }) =>
    modelWarnings.map(({ data }) => `${name}: ${data.harness} ${data.model} on ${data.workers}`),
  );

/**
 * Runs the scheduler and the operator's configuration view over an instance folder with `agents`,
 * by name. Each worker's preflight returns those of its lists in `offers` whose harness and provider
 * a checked brain or decision brain uses, as an executor does. `checks` has the brains and the
 * decision brains of each preflight. A preflight without brains fails while `refusesDecisions`, and
 * a preflight loses its connection at the brain `disconnectsAt`, after the brains before it.
 */
const withAgents = <A, E, R>(
  agents: Readonly<Record<string, string>>,
  offers: Map<WorkerName, ReadonlyArray<HarnessModels>>,
  use: (fixture: {
    readonly save: (files: ReadonlyArray<readonly [string, string]>) => Effect.Effect<void>;
    readonly read: Effect.Effect<ConfigurationView>;
    readonly check: (worker: WorkerName) => Effect.Effect<void>;
    readonly checks: Array<string>;
    readonly switches: { refusesDecisions: boolean; disconnectsAt: Option.Option<ModelId> };
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "usine-model-warnings-",
    });
    const root = InstanceDirectory.make(directory);
    yield* writeInstanceFiles(root, [
      ["usine.yaml", configurationFile()],
      ["projects/usine/loops/start-dev.md", loopFile],
      ...Object.entries(agents).map(([name, file]) => [`agents/${name}.md`, file] as const),
    ]);
    const checks: Array<string> = [];
    const switches = { refusesDecisions: false, disconnectsAt: Option.none<ModelId>() };
    const executor = Layer.mock(Executor)({
      kind: "local",
      sweep: Effect.void,
      preflight: (worker, brains, _slots, _image, decisions = []) =>
        Effect.suspend(() => {
          const labels = (each: ReadonlyArray<BrainSpec>) =>
            each.map(({ model }) => model).join(", ");
          checks.push(`${worker}: ${labels(brains)} | ${labels(decisions)}`);
          if (brains.length === 0 && switches.refusesDecisions)
            return Effect.fail(
              ExecutorOperationError.make({
                operation: "preflight",
                message: "The worker is unreachable",
                cause: new Error("offline"),
              }),
            );
          const listsFor = (asked: ReadonlyArray<BrainSpec>) =>
            (offers.get(worker) ?? []).filter(({ harness, provider }) =>
              asked.some(
                (brain) =>
                  brain.harness === harness &&
                  Option.exists(catalog.modelProvider(brain), ({ id }) => id === provider),
              ),
            );
          const lost = brains.findIndex(({ model }) =>
            Option.contains(switches.disconnectsAt, model),
          );
          const failed = brains[lost];
          if (failed !== undefined) {
            const passed = brains.slice(0, lost);
            return Effect.fail(
              ExecutorOperationError.make({
                operation: "preflight",
                message: "The connection closed",
                progress: Option.some(
                  HarnessProgress.make({
                    passed,
                    decisions: [],
                    failed: Option.some(failed),
                    models: listsFor(passed),
                  }),
                ),
                cause: new Error("closed"),
              }),
            );
          }
          return Effect.succeed({
            ...fullPreflight,
            models: listsFor([...brains, ...decisions]),
          });
        }),
    });
    return yield* Effect.gen(function* () {
      const instances = yield* CurrentInstance;
      const { config, agents: loaded } = yield* instances.get;
      const workers = yield* Layer.build(
        stepExecutorLayer(
          config,
          loaded.map((file) => file.agent.brain),
        ).pipe(
          Layer.provide(schedulerTestLayer),
          Layer.provide(executor),
          Layer.provide(testAppLayer),
        ),
      ).pipe(Effect.flatMap(startupChecked));
      const status = Context.get(workers, WorkerStatus);
      const configuration = yield* Layer.build(
        OperatorConfiguration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              unusedControls,
              Layer.succeed(RepositoryLabelProjectionReader)({ get: () => Effect.succeedNone }),
              Layer.merge(sourceReportsLayer(), cycleFailuresLayer({ poll: Effect.succeedNone })),
              Layer.succeed(WorkerStatus)(status),
            ),
          ),
        ),
      );
      return yield* use({
        save: (files) =>
          writeInstanceFiles(root, files).pipe(
            Effect.andThen(instances.reload),
            Effect.asVoid,
            Effect.orDie,
            Effect.provide(NodeServices.layer),
          ),
        read: instances.get.pipe(
          Effect.flatMap(Context.get(configuration, OperatorConfiguration).view),
          Effect.orDie,
        ),
        check: (worker) => status.runPreflight(worker).pipe(Effect.asVoid, Effect.orDie),
        checks,
        switches,
      });
    }).pipe(Effect.provide(reloadableInstanceLayer(root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("agent model warnings", () => {
  const claudeModels = list(claude, "anthropic", "opus", "claude-opus-5-6", "sonnet");

  it.live(
    "name the workers whose harness listed the provider's models without the agent's or its decision's",
    () =>
      withAgents(
        {
          developer: agentFile("claude claude-next"),
          alias: agentFile("claude opus"),
          resolved: agentFile("claude claude-opus-5-6"),
          decision: agentFile("claude sonnet", "claude-other"),
          both: agentFile("claude claude-twice", "claude-twice"),
          // Both harnesses use OpenAI, and each lists the model that the other lacks.
          codex: agentFile("codex gpt-opencode"),
          opencode: agentFile("opencode gpt-codex"),
          go: agentFile("opencode opencode-go/glm-next"),
          // Pi lists no models.
          pi: agentFile("pi gpt-next"),
        },
        new Map([
          [
            local,
            [
              claudeModels,
              list(codex, "openai", "gpt-codex"),
              list(opencode, "openai", "gpt-opencode"),
              list(opencode, "opencode-go", "opencode-go/glm-5.3"),
            ],
          ],
          [spare, [claudeModels]],
        ]),
        ({ read }) =>
          Effect.gen(function* () {
            const view = yield* read;
            assert.sameMembers(shown(view), [
              "developer: claude claude-next on local, spare",
              "decision: claude claude-other on local, spare",
              "both: claude claude-twice on local, spare",
              "codex: codex gpt-opencode on local",
              "opencode: opencode gpt-codex on local",
              "go: opencode opencode-go/glm-next on local",
            ]);
            const codes = new Set(
              view.agents.flatMap(({ modelWarnings }) => modelWarnings.map(({ code }) => code)),
            );
            assert.deepStrictEqual([...codes].map(String), ["usine.agent_model_not_offered"]);
          }),
      ),
  );

  it.live("ignore a paused worker, and end when no worker lists the provider's models", () => {
    const offers = new Map([
      [local, [list(claude, "anthropic", "sonnet")]],
      [spare, [claudeModels]],
    ]);
    return withAgents({ developer: agentFile("claude opus") }, offers, ({ save, read, check }) =>
      Effect.gen(function* () {
        const offered = yield* read;
        assert.deepStrictEqual(shown(offered), [], "one worker lists the model");
        yield* save([["usine.yaml", configurationFile([spare])]]);
        const paused = yield* read;
        assert.deepStrictEqual(shown(paused), ["developer: claude opus on local"]);
        offers.delete(local);
        yield* check(local);
        const unread = yield* read;
        assert.deepStrictEqual(shown(unread), []);
      }),
    );
  });

  it.live("compare a decision model with its own provider's list, which each check reads", () => {
    const offers = new Map([
      [
        local,
        [
          list(opencode, "openai", "gpt-test"),
          list(opencode, "opencode-go", "opencode-go/glm-5.3"),
        ],
      ],
    ]);
    const missing = "developer: opencode opencode-go/missing on local";
    return withAgents(
      { developer: agentFile("opencode gpt-test", "opencode-go/missing") },
      offers,
      ({ save, read, check, checks, switches }) =>
        Effect.gen(function* () {
          const atStartup = yield* read;
          assert.deepStrictEqual(shown(atStartup), [missing]);
          offers.set(local, [
            list(opencode, "openai", "gpt-test"),
            list(opencode, "opencode-go", "opencode-go/missing"),
          ]);
          checks.length = 0;
          yield* check(local);
          assert.deepStrictEqual(checks, ["local: gpt-test | opencode-go/missing"]);
          const manual = yield* read;
          assert.deepStrictEqual(shown(manual), []);

          yield* save([["agents/developer.md", agentFile("opencode gpt-test")]]);
          checks.length = 0;
          offers.set(local, [list(opencode, "opencode-go", "opencode-go/glm-5.3")]);
          const edited = agentFile("opencode gpt-test", "opencode-go/missing");
          yield* save([["agents/developer.md", edited]]);
          assert.sameMembers(checks, [
            "local:  | opencode-go/missing",
            "spare:  | opencode-go/missing",
          ]);
          const reloaded = yield* read;
          assert.deepStrictEqual(shown(reloaded), [missing], "the save applies with a warning");

          switches.refusesDecisions = true;
          yield* save([["agents/developer.md", agentFile("opencode gpt-test")]]);
          yield* save([
            ["agents/developer.md", agentFile("opencode gpt-test", "opencode-go/other")],
          ]);
          const refused = yield* read;
          assert.deepStrictEqual(shown(refused), [
            "developer: opencode opencode-go/other on local",
          ]);
        }),
    );
  });

  it.live("stay for one provider of a harness when a save checks a model of another", () => {
    const offers = new Map([
      [
        local,
        [
          list(opencode, "openai", "gpt-test"),
          list(opencode, "opencode-go", "opencode-go/glm-5.3"),
        ],
      ],
    ]);
    return withAgents(
      { developer: agentFile("opencode gpt-next"), reviewer: agentFile("opencode gpt-test") },
      offers,
      ({ save, read, checks }) =>
        Effect.gen(function* () {
          const openai = "developer: opencode gpt-next on local";
          const before = yield* read;
          assert.deepStrictEqual(shown(before), [openai]);
          checks.length = 0;
          yield* save([["agents/reviewer.md", agentFile("opencode opencode-go/glm-next")]]);
          assert.include(checks, "local: opencode-go/glm-next | ");
          const saved = yield* read;
          assert.sameMembers(shown(saved), [
            openai,
            "reviewer: opencode opencode-go/glm-next on local",
          ]);
        }),
    );
  });

  it.live("end for a model that a check listed before it lost its connection", () => {
    const offers = new Map([
      [local, [list(claude, "anthropic", "sonnet"), list(codex, "openai", "gpt-codex")]],
    ]);
    return withAgents(
      { developer: agentFile("claude claude-next"), reviewer: agentFile("codex gpt-next") },
      offers,
      ({ read, check, checks, switches }) =>
        Effect.gen(function* () {
          const reviewer = "reviewer: codex gpt-next on local";
          const before = yield* read;
          assert.sameMembers(shown(before), ["developer: claude claude-next on local", reviewer]);
          offers.set(local, [
            list(claude, "anthropic", "sonnet", "claude-next"),
            list(codex, "openai", "gpt-codex", "gpt-next"),
          ]);
          switches.disconnectsAt = Option.some(ModelId.make("gpt-next"));
          checks.length = 0;
          yield* check(local);
          assert.deepStrictEqual(checks, ["local: claude-next, gpt-next | "]);
          const after = yield* read;
          assert.deepStrictEqual(shown(after), [reviewer], "Codex wasn't asked again");
        }),
    );
  });

  it.live("don't refuse a save, show for an admin, and end when a worker lists the model", () => {
    const offers = new Map([[local, [list(claude, "anthropic", "sonnet")]]]);
    return withAgents({ developer: agentFile("claude sonnet") }, offers, ({ save, read, check }) =>
      Effect.gen(function* () {
        const before = yield* read;
        assert.deepStrictEqual(shown(before), []);

        yield* save([["agents/developer.md", agentFile("claude claude-next")]]);
        const saved = yield* read;
        assert.strictEqual(saved.agents[0]?.model, "claude-next");
        assert.deepStrictEqual(shown(saved), ["developer: claude claude-next on local"]);
        assert.deepStrictEqual(
          configurationSummary(saved).agents[0]?.modelWarnings,
          saved.agents[0]?.modelWarnings,
        );

        const member = yield* read.pipe(
          Effect.provideService(RequestPermissions, [
            PermissionGrant.make({
              permission: "read",
              scope: ProjectScope.make({ project: ProjectId.make("usine") }),
            }),
          ]),
        );
        assert.deepStrictEqual(shown(member), [], "a warning names workers");

        offers.set(local, [list(claude, "anthropic", "sonnet", "claude-next")]);
        yield* check(local);
        const after = yield* read;
        assert.deepStrictEqual(shown(after), []);
      }),
    );
  });
});
