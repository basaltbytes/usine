import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { ConfigurationView } from "@usine/api/configuration";
import { PermissionGrant, ProjectScope, RequestPermissions } from "@usine/core/access";
import { DecisionBrain } from "@usine/core/agent";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { ModelProviderId } from "@usine/core/agent/provider";
import { InstanceDirectory } from "@usine/core/instance";
import { ProjectId } from "@usine/core/project";
import { WorkerName } from "@usine/core/worker";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { Executor, fullPreflight } from "@usine/executor";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Result } from "effect";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import { OperatorConfiguration } from "../src/operator/configuration/configuration.ts";
import { agentModelWarnings } from "../src/operator/configuration/model-warnings.ts";
import { configurationSummary } from "../src/operator/configuration/projection.ts";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { recordPreflight, unchecked, WorkerStatus } from "../src/worker-status.ts";
import { testAppLayer } from "./support/github-app.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./support/instance-folder.ts";
import { cycleFailuresLayer, schedulerTestLayer, sourceReportsLayer } from "./support/sources.ts";

const claude = Harness.make("claude");
const pi = Harness.make("pi");
const opencode = Harness.make("opencode");
const checkedAt = DateTime.makeUnsafe("2026-12-24T09:00:00Z");

const list = (harness: Harness, provider: string, models: ReadonlyArray<string>) =>
  HarnessModels.make({
    harness,
    provider: ModelProviderId.make(provider),
    models: models.map((model) => ModelId.make(model)),
  });

/** Returns the record of a passed preflight of `harness` on `worker` that listed `models`. */
const checked = (worker: string, harness: Harness, ...models: ReadonlyArray<HarnessModels>) =>
  recordPreflight(
    unchecked(WorkerName.make(worker)),
    [BrainSpec.make({ harness, model: ModelId.make("any-model"), effort: "high" })],
    checkedAt,
    Result.succeed({ ...fullPreflight, models }),
  );

const agent = (harness: Harness, model: string, decision?: string) => ({
  harness,
  model: ModelId.make(model),
  decision: Option.map(Option.fromUndefinedOr(decision), (name) =>
    DecisionBrain.make({ model: ModelId.make(name), effort: "low" }),
  ),
});

const worker = (name: string, paused = false) => ({ name: WorkerName.make(name), paused });

const sentences = (...args: Parameters<typeof agentModelWarnings>) =>
  agentModelWarnings(...args).map(({ message }) => message);

describe("agent model warnings", () => {
  const offered = list(claude, "anthropic", ["opus", "claude-opus-5-6", "sonnet"]);

  it("names the workers that listed models without the agent's", () => {
    const warnings = agentModelWarnings(
      agent(claude, "claude-next"),
      [worker("local"), worker("spare"), worker("unchecked")],
      [checked("local", claude, offered), checked("spare", claude, offered)],
    );
    assert.deepStrictEqual(
      warnings.map(({ code, data }) => ({ code: String(code), data })),
      [
        {
          code: "usine.agent_model_not_offered",
          data: { model: "claude-next", harness: "claude", workers: "local, spare" },
        },
      ],
    );
  });

  it("gives none when one worker offers the model, by its alias or the model it resolves to", () => {
    const preflights = [
      checked("local", claude, list(claude, "anthropic", ["sonnet"])),
      checked("spare", claude, offered),
    ];
    for (const model of ["opus", "claude-opus-5-6"])
      assert.deepStrictEqual(
        sentences(agent(claude, model), [worker("local"), worker("spare")], preflights),
        [],
      );
  });

  it("gives none for a harness that lists no models, or whose list couldn't be read", () => {
    const workers = [worker("local")];
    assert.deepStrictEqual(sentences(agent(pi, "gpt-next"), workers, [checked("local", pi)]), []);
    assert.deepStrictEqual(
      sentences(agent(claude, "claude-next"), workers, [checked("local", claude)]),
      [],
    );
  });

  it("ignores the list of a paused worker", () => {
    const preflights = [
      checked("local", claude, list(claude, "anthropic", ["sonnet"])),
      checked("paused", claude, offered),
    ];
    const opus = agent(claude, "claude-opus-5-6");
    assert.lengthOf(sentences(opus, [worker("local"), worker("paused", true)], preflights), 1);
    assert.deepStrictEqual(sentences(opus, [worker("paused", true)], preflights), []);
    assert.deepStrictEqual(
      sentences(agent(claude, "claude-next"), [worker("paused", true)], preflights),
      [],
    );
  });

  it("compares a model only with the lists of its provider", () => {
    const go = checked("local", opencode, list(opencode, "opencode-go", ["opencode-go/glm-5.3"]));
    const workers = [worker("local")];
    assert.deepStrictEqual(sentences(agent(opencode, "gpt-next"), workers, [go]), []);
    assert.lengthOf(sentences(agent(opencode, "opencode-go/glm-next"), workers, [go]), 1);
  });

  it("warns about the decision model too, and once when both are the same", () => {
    const local = checked("local", claude, offered);
    const of = (model: string, decision: string) =>
      agentModelWarnings(agent(claude, model, decision), [worker("local")], [local]).map(
        ({ data }) => data.model,
      );
    assert.deepStrictEqual(of("sonnet", "claude-next"), ["claude-next"]);
    assert.deepStrictEqual(of("claude-next", "claude-other"), ["claude-next", "claude-other"]);
    assert.deepStrictEqual(of("claude-next", "claude-next"), ["claude-next"]);
  });
});

const developerFile = (model: string) => `---
harness: claude
model: ${model}
effort: high
---
Implement the issue.
`;

const files = [
  [
    "usine.yaml",
    `version: 2
repos:
  - name: basaltbytes/usine
projects:
  - id: usine
    name: usine
    repositories: [basaltbytes/usine]
workers:
  - name: local
    kind: local
    max_concurrent_attempts: 1
`,
  ],
  ["agents/developer.md", developerFile("sonnet")],
  [
    "projects/usine/loops/start-dev.md",
    `---
trigger:
  on: github.issue
  if: "true"
agent: developer
step: implement
---
Implement the issue.
`,
  ],
] as const;

const unusedControls = Layer.succeed(LoopControl)({
  awaitUnpaused: () => Effect.die("unused"),
  isPaused: () => Effect.die("unused"),
  pause: () => Effect.die("unused"),
  unpause: () => Effect.die("unused"),
  states: Effect.succeed([]),
});

describe("the warning of a saved agent", () => {
  it.live(
    "doesn't refuse the save, shows for an admin, and ends when a worker lists the model",
    () =>
      Effect.gen(function* () {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "usine-model-warnings-",
        });
        const root = InstanceDirectory.make(directory);
        yield* writeInstanceFiles(root, files);
        yield* Effect.gen(function* () {
          let offered = ["sonnet"];
          const executor = Layer.mock(Executor)({
            kind: "local",
            sweep: Effect.void,
            preflight: () =>
              Effect.sync(() => ({
                ...fullPreflight,
                models: [list(claude, "anthropic", offered)],
              })),
          });
          const instances = yield* CurrentInstance;
          const { config, agents } = yield* instances.get;
          const workers = yield* Layer.build(
            stepExecutorLayer(
              config,
              agents.map((file) => file.agent.brain),
            ).pipe(
              Layer.provide(schedulerTestLayer),
              Layer.provide(executor),
              Layer.provide(testAppLayer),
            ),
          );
          const status = Context.get(workers, WorkerStatus);
          const configuration = yield* Layer.build(
            OperatorConfiguration.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  unusedControls,
                  Layer.succeed(RepositoryLabelProjectionReader)({
                    get: () => Effect.succeedNone,
                  }),
                  Layer.merge(
                    sourceReportsLayer(),
                    cycleFailuresLayer({ poll: Effect.succeedNone }),
                  ),
                  Layer.succeed(WorkerStatus)(status),
                ),
              ),
            ),
          );
          const read = Effect.gen(function* () {
            const instance = yield* instances.get;
            return yield* Context.get(configuration, OperatorConfiguration).view(instance);
          });
          const shown = (view: ConfigurationView) =>
            view.agents.flatMap(({ modelWarnings }) => modelWarnings.map(({ data }) => data));

          const before = yield* read;
          assert.deepStrictEqual(shown(before), []);

          yield* writeInstanceFiles(root, [["agents/developer.md", developerFile("claude-next")]]);
          yield* instances.reload;
          const saved = yield* read;
          assert.strictEqual(saved.agents[0]?.model, "claude-next");
          const warning = { model: "claude-next", harness: "claude", workers: "local" };
          assert.deepStrictEqual(shown(saved), [warning]);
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

          offered = ["sonnet", "claude-next"];
          yield* status.runPreflight(WorkerName.make("local"));
          const after = yield* read;
          assert.deepStrictEqual(shown(after), []);
        }).pipe(Effect.provide(reloadableInstanceLayer(root)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
