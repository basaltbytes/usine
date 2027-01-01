import { LoopEffects } from "@usine/engine/effects";
import { idleCiMonitor } from "./ci.ts";
import { assert } from "@effect/vitest";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { AgentFile } from "@usine/config/agent";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName } from "@usine/core/loop";
import { Selector } from "@usine/config/selector";
import { UsineConfig } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { InstanceDirectory } from "@usine/core/instance";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import type { RunEngine } from "@usine/engine/engine";
import { StepExecutor } from "@usine/engine/step-executor";
import type { TriggerCondition } from "@usine/engine/trigger-condition";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { Source } from "@usine/expression/expression-engine";
import { type IssuePayload, RepositoryLabelCatalog, GitHubPolling } from "@usine/github/polling";
import { Effect, Layer, Option, Schema } from "effect";
import {
  alwaysHoldsLayer,
  inertGitHubLabelWriterLayer,
  gitHubHostOverStore,
  type TestPolling,
  testPollingLayer,
} from "./polling.ts";
import { catalogPools } from "./pools.ts";
import { appIdentityKind } from "./github-app.ts";
import { celWithStreams, issueStream } from "./streams.ts";
import { intakeLayer } from "./intake.ts";

export const watchedRepository = RepositoryName.make("basaltbytes/usine");
export const emptyLabelCatalog = RepositoryLabelCatalog.make({
  entityTag: Option.none(),
  labels: [],
});

export const config = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [
    { name: watchedRepository, tags: ["active"] },
    { name: "basaltbytes/unwatched", tags: ["inactive"] },
  ],
  settings: { ci_poll_interval: 60 },
});

export const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
  persona: AgentPersona.make("Implement the issue."),
});

export const issueLoop = (name: string) =>
  Effect.gen(function* () {
    return LoopFile.make({
      name: LoopName.make(name),
      trigger: Trigger.make({
        on: issueStream.name,
        if: Source.make(
          'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready")',
        ),
      }),
      selector: Option.some(
        Selector.make({
          repos: Option.some([
            (yield* config).repos[0]?.name ?? assert.fail("missing watched repo"),
          ]),
          tags: Option.none(),
        }),
      ),
      approval: "required",
      step: StepName.make("run"),
      agent: agent.name,
      body: PromptTemplate.make("Implement issue {{ item.number }}."),
    });
  });

export const instanceWith = (loops: ReadonlyArray<LoopFile>) =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* config,
      agents: [agent],
      invalidAgents: [],
      loops,
      quarantinedLoops: [],
      warnings: [],
    });
  });

export const issuePayload = (labels: ReadonlyArray<string>, number = 28): IssuePayload => ({
  number,
  title: "Polling triggers",
  body: "Build the trigger path.",
  url: "https://github.com/basaltbytes/usine/issues/28",
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-08-30T10:00:00Z",
  updatedAt: "2026-08-30T20:00:00Z",
  closedAt: null,
  author: { login: "PhilDL" },
  issueType: null,
  milestone: null,
  labelEvents: {},
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

export const waitForState = Effect.fn("test.waitForState")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
  tag: "Canceled" | "Running" | "Succeeded" | "Waiting",
) {
  for (let poll = 0; poll < 500; poll += 1) {
    const snapshot = yield* engine.inspect(runId);
    if (snapshot.run.state._tag === tag) return snapshot;
    yield* Effect.sleep("10 millis");
  }
  return yield* Effect.die(`Run ${runId} did not reach ${tag}`);
});

export const claimedRun = (cycle: Effect.Success<ReturnType<TestPolling["Service"]["poll"]>>) => {
  const submission = cycle.submissions[0];
  assert(submission !== undefined && submission._tag === "Claimed");
  return submission.runId;
};

const gatedExecutor = StepExecutor.of({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () => Effect.die("an approval-gated test run must not reserve a worker"),
  execute: () => Effect.die("an approval-gated test run must not start an Attempt"),
});

export const successfulExecutor = (message: string) =>
  Layer.succeed(StepExecutor)({
    ...gatedExecutor,
    reserve: () =>
      Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
    execute: () =>
      Effect.succeed(StepCompletion.fromResult(StepResult.make({ message, facts: [] }))),
  });

export const runtimeLayer = (
  directory: InstanceDirectory,
  github: GitHubPolling["Service"],
  executor: Layer.Layer<StepExecutor> = Layer.succeed(StepExecutor)(gatedExecutor),
  condition: Layer.Layer<TriggerCondition> = alwaysHoldsLayer,
  labels: Layer.Layer<LoopEffects> = LoopEffects.none,
) => {
  const engine = localEngineLayer(directory).pipe(
    Layer.provide(catalogPools),
    Layer.provide(executor),
    Layer.provide(condition),
    Layer.provide(labels),
  );
  const parser = ConfigParser.layer.pipe(Layer.provide(celWithStreams));
  const dependencies = Layer.mergeAll(
    appIdentityKind,
    engine,
    celWithStreams,
    parser,
    inertGitHubLabelWriterLayer,
    Layer.succeed(GitHubPolling, github),
  );
  return Layer.merge(
    dependencies,
    testPollingLayer().pipe(
      Layer.provide(gitHubHostOverStore),
      Layer.provide(intakeLayer),
      Layer.provide(idleCiMonitor),
      Layer.provide(dependencies),
    ),
  );
};
