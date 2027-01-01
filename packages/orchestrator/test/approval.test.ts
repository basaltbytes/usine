import { FactoryDepth } from "@usine/core/factory-event";
import { gitHubPluginName } from "@usine/github/items";
import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ManagedRepo } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { LoopFile } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { AttemptTask } from "@usine/core/attempt";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { DedupKey } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { RepositoryRevision } from "@usine/core/repository";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import { layer, observationLayer } from "@usine/engine/local-sqlite";
import { RunReader } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { DateTime, Effect, FileSystem, Layer, Logger, Option, Schema, Schedule } from "effect";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import type { ApprovalBasis, ApprovalLabel } from "@usine/core/run/approval";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { triggerSubmission } from "../src/trigger-submission.ts";
import type { Source } from "@usine/core/expression";
import { gitHubApprovalNotes } from "@usine/github/items";
import { issueStream } from "@usine/plugin-github";
import { declaredWorkers, runView } from "../src/operator/projection.ts";
import { alwaysHoldsLayer } from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { celWithStreams } from "./support/streams.ts";

const condition = 'item.labelEvents["ready-for-agent"].actor.type != "User"';
const label = (actor: Schema.Json) => ({
  labelEvents: { "ready-for-agent": { actor, createdAt: "2026-10-30T12:00:00Z" } },
});
const executor = Layer.succeed(StepExecutor)({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () =>
    Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
  execute: () =>
    Effect.succeed(StepCompletion.fromResult(StepResult.make({ message: "Completed", facts: [] }))),
});
const parser = ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams));

for (const scenario of [
  {
    name: "member label starts immediately",
    payload: label({ login: "alice", type: "User" }),
    approval: condition,
    state: "Succeeded",
    warning: false,
    basis: "condition",
    ask: "ready-for-agent",
    labels: [{ label: "ready-for-agent", actor: "alice", actorType: "User" }],
  },
  {
    name: "bot label requires approval",
    payload: label({ login: "usine-phildl", type: "Bot" }),
    approval: condition,
    state: "Waiting",
    warning: false,
    basis: "condition",
    ask: "ready-for-agent",
    labels: [{ label: "ready-for-agent", actor: "usine-phildl", actorType: "Bot" }],
  },
  {
    name: "failed expression requires approval",
    payload: {},
    approval: "1 / 0 > 0",
    state: "Waiting",
    warning: true,
    basis: "condition-error",
  },
  {
    name: "fixed required keeps the gate",
    payload: {},
    approval: "required",
    state: "Waiting",
    warning: false,
    basis: "loop",
  },
  {
    name: "fixed none skips the gate",
    payload: {},
    approval: "none",
    state: "Succeeded",
    warning: false,
    basis: "loop",
  },
  {
    name: "member label requires approval with a personal identity",
    payload: label({ login: "alice", type: "User" }),
    approval: condition,
    state: "Waiting",
    warning: false,
    basis: "identity",
    identity: "personal",
  },
  {
    name: "author condition requires approval with a personal identity",
    payload: { author: { login: "octocat" } },
    approval: 'item.author.login != "octocat"',
    state: "Waiting",
    warning: false,
    basis: "identity",
    identity: "personal",
  },
  {
    name: "comment author condition requires approval with a personal identity",
    payload: { comments: { nodes: [] } },
    approval: 'item.comments.nodes.exists(comment, comment.author.login == "octocat")',
    state: "Waiting",
    warning: false,
    basis: "identity",
    identity: "personal",
  },
  {
    name: "author condition applies with the App",
    payload: { author: { login: "octocat" } },
    approval: 'item.author.login != "octocat"',
    state: "Succeeded",
    warning: false,
    basis: "condition",
  },
  {
    name: "condition without actors or authors applies with a personal identity",
    payload: {},
    approval: "1 > 2",
    state: "Succeeded",
    warning: false,
    basis: "condition",
    identity: "personal",
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly payload: Schema.Json;
  readonly approval: string;
  readonly state: string;
  readonly warning: boolean;
  readonly basis: ApprovalBasis;
  readonly ask?: string | null;
  readonly labels?: ReadonlyArray<typeof ApprovalLabel.Encoded>;
  readonly identity?: GitHubIdentityKind;
}>) {
  it.live(scenario.name, () => {
    const warnings: Array<string> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(jsonKey(message));
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-approval-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const config = yield* ConfigParser;
      const expressions = yield* ExpressionEngine;
      const loop = yield* config.parseLoopFile(
        InstancePath.make("loops/start-dev.md"),
        `---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\napproval: '${scenario.approval}'\n---\nImplement.`,
      );
      const agent = yield* config.parseAgentFile(
        InstancePath.make("agents/developer.md"),
        "---\nharness: codex\nmodel: gpt-5.6-sol\noptions: { effort: high }\n---\nImplement.",
      );
      const identity = "identity" in scenario ? scenario.identity : "app";
      const options = {
        source: gitHubPluginName,
        subject: Option.none(),
        factoryDepth: FactoryDepth.make(0),
        loop,
        agent: agent.agent,
        repository: yield* Schema.decodeEffect(ManagedRepo)({ name: "acme/project" }),
        payload: yield* Schema.decodeEffect(Schema.Json)(scenario.payload),
        dedupKey: DedupKey.make("approval-event"),
        cycleGeneration: CycleGeneration.make(0),
        itemKey: ItemKey.make("github:acme/project:1"),
        lanes: Option.none(),
        labels: Option.none(),
        stream: issueStream,
        approvalNotes: (policy: Source) => gitHubApprovalNotes(identity, policy, scenario.payload),
        receivedAt: DateTime.makeUnsafe("2026-10-30T12:00:00Z"),
        revision: RepositoryRevision.make("HEAD"),
        task: AttemptTask.make("Implement."),
        parentModel: Option.none(),
      };
      const submission = yield* triggerSubmission(expressions, options);
      const decision = Option.getOrThrow(submission.approvalDecision);
      expect(decision.required).toBe(scenario.state === "Waiting");
      expect(decision.basis).toBe(scenario.basis);
      expect(decision.condition).toBe(scenario.basis === "loop" ? null : scenario.approval);
      expect(decision.error === null).toBe(!scenario.warning);
      if ("ask" in scenario) {
        expect(decision.askLabel).toBe(scenario.ask);
        expect(decision.labels.map((read) => ({ ...read }))).toEqual(scenario.labels);
      }
      expect(warnings.some((line) => line.includes("Approval evaluation failed"))).toBe(
        scenario.warning,
      );
      const runtime = layer(directory).pipe(
        Layer.provide(catalogPools),
        Layer.provide(executor),
        Layer.provide(alwaysHoldsLayer),
        Layer.provide(LoopEffects.none),
      );
      const runId = yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const submitted = yield* engine.submit(submission);
        if (submitted._tag !== "Claimed") return yield* Effect.die("run was not claimed");
        const inspect = engine.inspect(submitted.runId);
        const snapshot = yield* inspect.pipe(
          Effect.repeat({
            until: (snapshot) => snapshot.run.state._tag === scenario.state,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("5 seconds"),
        );
        expect(snapshot.approvalDecision).toEqual(submission.approvalDecision);
        expect(snapshot.attempts).toHaveLength(scenario.state === "Waiting" ? 0 : 1);
        // A repeated event keeps the original decision after a configuration edit.
        const changed = yield* triggerSubmission(expressions, {
          ...options,
          loop: LoopFile.make({ ...loop, approval: "required" }),
        });
        yield* engine.submit(changed);

        expect((yield* inspect).approvalDecision).toEqual(submission.approvalDecision);
        return submitted.runId;
      }).pipe(Effect.provide(runtime));
      yield* Effect.gen(function* () {
        const reader = yield* RunReader;
        const snapshot = yield* reader.inspect(runId);
        const [summary] = yield* reader.list({ closedLimit: 10 });
        expect(snapshot.approvalDecision).toEqual(submission.approvalDecision);
        expect(summary?.approvalDecision).toEqual(submission.approvalDecision);
        expect(runView(snapshot, new Set(), declaredWorkers([])).approvalDecision).toEqual(
          Option.getOrNull(submission.approvalDecision),
        );
      }).pipe(Effect.provide(observationLayer(directory)));
    }).pipe(
      Effect.provide(
        parser.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Logger.layer([logger])),
        ),
      ),
    );
  });
}
