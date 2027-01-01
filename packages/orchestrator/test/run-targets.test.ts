// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { ModelProviderId } from "@usine/core/agent/provider";
import { RunId } from "@usine/core/run";
import { Effect, Option } from "effect";
import { writeInstanceFiles } from "./support/instance-folder.ts";
import { assertQueued, leaseOf } from "./support/leases.ts";
import {
  agentMd,
  instanceYaml,
  loopMd,
  submissionOf,
  withFixture,
  workerA,
  workerB,
} from "./support/targeting.ts";

const run = RunId.make("run-queued");

/** An agent that the instance no longer has, but that a Run still uses. */
const removedAgent = (harness: string, model: string) =>
  Agent.make({
    name: AgentName.make("removed"),
    brain: BrainSpec.make({
      harness: Harness.make(harness),
      model: ModelId.make(model),
      options: { effort: Effort.make("medium") },
    }),
    persona: AgentPersona.make("Work on the task."),
  });

describe("the workers of a queued Run after a reload", () => {
  it.live("never leases a worker that can't run the Run's own model", () => {
    const workers = (paused: boolean) =>
      instanceYaml([
        { name: "worker-a", destination: "a.example", gateway: "opencode-go", paused },
        { name: "worker-b", destination: "b.example", gateway: "openai-responses" },
      ]);
    return withFixture(
      [
        ["usine.yaml", workers(true)],
        ["agents/dev.md", agentMd("opencode", "opencode-go/glm-5.3")],
        ["projects/app/loops/work.md", loopMd("dev", ["worker-a"])],
      ],
      { kind: "ssh" },
      ({ steps, status, instances, root, agentOf }) =>
        Effect.gen(function* () {
          const dev = yield* agentOf("dev");
          const waiting = yield* Effect.forkChild(
            steps.reserve(run, submissionOf(dev, 1, "app/work"), Option.none()),
          );
          yield* assertQueued(status, run, waiting, "worker-a is paused");

          // worker-b now runs OpenCode for the agent, but its gateway has no route to the old model.
          yield* writeInstanceFiles(root, [
            ["agents/dev.md", agentMd("opencode", "openai/gpt-5")],
            ["projects/app/loops/work.md", loopMd("dev", ["worker-b"])],
          ]);
          yield* instances.reload;
          yield* assertQueued(status, run, waiting, "worker-b can't run the submitted model");

          yield* writeInstanceFiles(root, [
            ["usine.yaml", workers(false)],
            ["projects/app/loops/work.md", loopMd("dev", ["worker-a", "worker-b"])],
          ]);
          yield* instances.reload;
          const lease = yield* leaseOf(waiting);
          assert.strictEqual(lease.worker, workerA);
        }),
    );
  });

  it.live("isn't left without a worker by what an agent on another worker runs", () => {
    const workers = (paused: boolean) =>
      instanceYaml([
        { name: "worker-a", paused },
        { name: "worker-b", paused },
      ]);
    return withFixture(
      [
        ["usine.yaml", workers(true)],
        ["agents/dev.md", agentMd("codex", "gpt-5")],
        ["agents/other.md", agentMd("codex", "gpt-5")],
        ["projects/app/loops/work.md", loopMd("dev", ["worker-a"])],
        ["projects/app/loops/other.md", loopMd("other", ["worker-b"])],
      ],
      {},
      ({ steps, status, instances, root, agentOf }) =>
        Effect.gen(function* () {
          const dev = yield* agentOf("dev");
          const waiting = yield* Effect.forkChild(
            steps.reserve(run, submissionOf(dev, 1, "app/work"), Option.none()),
          );
          yield* assertQueued(status, run, waiting, "both workers are paused");

          // Only worker-b still has the submitted model in its roster.
          yield* writeInstanceFiles(root, [
            ["usine.yaml", workers(false)],
            ["agents/dev.md", agentMd("codex", "gpt-5.1")],
          ]);
          yield* instances.reload;
          const lease = yield* leaseOf(waiting);
          assert.strictEqual(lease.worker, workerA);
        }),
    );
  });

  it.live.each([
    {
      why: "checks its model",
      first: { harness: "codex", model: "gpt-5.1" },
      second: { harness: "codex", model: "gpt-5" },
    },
    {
      why: "checks its harness, when none checks its model",
      first: { harness: "claude", model: "claude-sonnet-4-6" },
      second: { harness: "codex", model: "gpt-5.1" },
    },
  ])("goes to the worker that $why", ({ first, second }) =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        ["agents/first.md", agentMd(first.harness, first.model, ["worker-a"])],
        ["agents/second.md", agentMd(second.harness, second.model, ["worker-b"])],
        ["projects/app/loops/first.md", loopMd("first")],
      ],
      {},
      ({ steps }) =>
        Effect.gen(function* () {
          const lease = yield* steps.reserve(
            run,
            submissionOf(removedAgent("codex", "gpt-5"), 1, "app/removed"),
            Option.none(),
          );
          assert.strictEqual(lease.worker, workerB);
        }),
    ),
  );

  it.live("goes to a worker that can run its model when none checks its harness", () =>
    withFixture(
      [
        [
          "usine.yaml",
          instanceYaml([
            { name: "worker-a", destination: "a.example", gateway: "openai-responses" },
            { name: "worker-b", destination: "b.example", gateway: "opencode-go" },
          ]),
        ],
        ["agents/other.md", agentMd("codex", "gpt-5", ["worker-a"])],
        ["projects/app/loops/other.md", loopMd("other")],
      ],
      { kind: "ssh" },
      ({ steps }) =>
        Effect.gen(function* () {
          const lease = yield* steps.reserve(
            run,
            submissionOf(removedAgent("opencode", "opencode-go/glm-5.3"), 1, "app/removed"),
            Option.none(),
          );
          assert.strictEqual(lease.worker, workerB);
        }),
    ),
  );
});

describe("a stored loop whose plugin isn't loaded", () => {
  it.live("keeps its agent's checks and its Runs on the loop's workers", () =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        ["agents/dev.md", agentMd("claude", "claude-sonnet-4-6")],
        ["projects/app/loops/stored.md", loopMd("dev", ["worker-b"])],
      ],
      { unloaded: ["app/stored"], failHarnessOn: new Map([[workerA, new Set(["claude"])]]) },
      ({ status, checks, instances, root }) =>
        Effect.gen(function* () {
          assert.sameMembers(checks, ["worker-a: ", "worker-b: claude/claude-sonnet-4-6"]);
          const unavailable = yield* status.unavailable;
          assert.deepStrictEqual(unavailable, []);

          checks.length = 0;
          yield* writeInstanceFiles(root, [
            ["agents/dev.md", agentMd("claude", "claude-opus-5-6")],
          ]);
          yield* instances.reload;
          assert.deepStrictEqual(checks, ["worker-b: claude/claude-opus-5-6"]);
        }),
    ),
  );

  it.live("keeps the Runs that it started on its workers", () =>
    withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        // Both workers check the agent's model, so only the stored loop's targets exclude worker-a.
        ["agents/dev.md", agentMd("codex", "gpt-5")],
        ["projects/app/loops/any.md", loopMd("dev")],
        ["projects/app/loops/stored.md", loopMd("dev", ["worker-b"])],
      ],
      { unloaded: ["app/stored"] },
      ({ steps, agentOf }) =>
        Effect.gen(function* () {
          const dev = yield* agentOf("dev");
          const lease = yield* steps.reserve(
            run,
            submissionOf(dev, 1, "app/stored"),
            Option.none(),
          );
          assert.strictEqual(lease.worker, workerB);
        }),
    ),
  );

  it.live("limits the model warnings of its agent to its workers", () => {
    const offered = (model: string) => [
      HarnessModels.make({
        harness: Harness.make("claude"),
        provider: ModelProviderId.make("anthropic"),
        models: [ModelId.make(model)],
      }),
    ];
    return withFixture(
      [
        ["usine.yaml", instanceYaml([{ name: "worker-a" }, { name: "worker-b" }])],
        ["agents/dev.md", agentMd("claude", "claude-only-on-a")],
        ["agents/other.md", agentMd("claude", "claude-only-on-a", ["worker-a"])],
        ["projects/app/loops/stored.md", loopMd("dev", ["worker-b"])],
      ],
      {
        unloaded: ["app/stored"],
        offers: new Map([
          [workerA, offered("claude-only-on-a")],
          [workerB, offered("claude-other")],
        ]),
      },
      ({ readConfig }) =>
        Effect.gen(function* () {
          const { agents } = yield* readConfig;
          assert.deepStrictEqual(
            agents.map(({ name, modelWarnings }) => [
              name,
              modelWarnings.map(({ data }) => data.workers),
            ]),
            [
              [AgentName.make("dev"), ["worker-b"]],
              [AgentName.make("other"), []],
            ],
          );
        }),
    );
  });
});
