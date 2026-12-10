import { Harness } from "@usine/core/agent/brain";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { assert, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { ConfigParser } from "@usine/config/parser";
import { LoadedInstance } from "@usine/config/instance";
import { RunId } from "@usine/core/run";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { ItemProjection } from "@usine/engine/item-projection";
import { Effect, Layer, Option, Schema } from "effect";
import { evaluateItem } from "../src/polling/loop-evaluation.ts";
import { resolveTriggerLoop } from "../src/trigger-submission.ts";
import { repositoryLabelProjectionReaderLayer } from "./support/polling.ts";
import { appIdentityKind } from "./support/github-app.ts";
import { celWithStreams } from "./support/streams.ts";

it.effect.each(["github.issue", "github.pr"] as const)(
  "pins each %s Event to its worker revision, including a later push",
  (source) =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: "acme/demo" }],
      });
      const repository = config.repos[0] ?? assert.fail("missing repository");
      const parser = yield* ConfigParser;
      const loop = yield* parser.parseLoopFile(
        InstancePath.make("loops/review.md"),
        `---\ntrigger:\n  on: ${source}\n  if: 'true'\nagent: reviewer\n---\nInspect item {{ item.number }}.`,
      );
      const agent = yield* Schema.decodeEffect(AgentFile)({
        name: "reviewer",
        harness: Harness.make("codex"),
        model: "gpt-5.6-sol",
        effort: "high",
        persona: "Review the code.",
      });
      const instance = LoadedInstance.make({
        config,
        agents: [agent],
        invalidAgents: [],
        loops: [loop],
        quarantinedLoops: [],
        warnings: [],
      });
      const resolved = yield* resolveTriggerLoop(instance, loop);
      const submissions: Array<Submission> = [];
      const engine = Layer.succeed(RunEngine)({
        awaitingCi: Effect.succeed([]),
        settleCi: () => Effect.void,
        resolveFailure: () => Effect.void,
        pickOutcome: () => Effect.void,
        intervene: () => Effect.void,
        approve: () => Effect.die("unused"),
        cancel: () => Effect.die("unused"),
        discardLeftovers: () => Effect.die("unused"),
        inspect: () => Effect.die("unused"),
        reconcile: Effect.die("unused"),
        admitCiFixes: Effect.die("unused"),
        drain: Effect.void,
        waitForUpgrade: () => Effect.void,
        cancelUpgrade: Effect.void,
        upgradeDrain: Effect.succeedNone,
        capacityWaits: Effect.succeed([]),
        retry: () => Effect.die("unused"),
        runAgain: () => Effect.die("unused"),
        revoke: () => Effect.succeed([]),
        transcript: () => Effect.die("unused"),
        submit: (submission) =>
          Effect.sync(() => {
            submissions.push(submission);
            return Claimed.make({
              eventId: submission.event.id,
              runId: RunId.make(submission.event.id),
            });
          }),
      });
      for (const digit of ["a", "b"]) {
        const sha = digit.repeat(40);
        const projection = yield* Schema.decodeEffect(ItemProjection)({
          repository: repository.name,
          source,
          number: 63,
          itemKey: "acme/demo/63",
          contentHash: digit.repeat(64),
          payload: source === "github.pr" ? { number: 63, headRefOid: sha } : { number: 63 },
        });
        yield* evaluateItem(repository, Option.none(), [resolved], {
          projection,
          cycleGeneration: CycleGeneration.make(0),
        }).pipe(Effect.provide(engine));
        assert.strictEqual(submissions.at(-1)?.revision, source === "github.pr" ? sha : "HEAD");
      }
      assert.strictEqual(submissions.length, 2);
      assert.notStrictEqual(submissions[0]?.event.id, submissions[1]?.event.id);
      if (source === "github.pr") {
        const invalid = yield* Schema.decodeEffect(ItemProjection)({
          repository: repository.name,
          source,
          number: 63,
          itemKey: "acme/demo/63",
          contentHash: "c".repeat(64),
          payload: { number: 63, headRefOid: "missing-head" },
        });
        const error = yield* evaluateItem(repository, Option.none(), [resolved], {
          projection: invalid,
          cycleGeneration: CycleGeneration.make(0),
        }).pipe(Effect.provide(engine), Effect.flip);
        assert.strictEqual(error._tag, "InvalidGitHubResponseError");
        assert.strictEqual(submissions.length, 2);
      }
    }).pipe(
      Effect.provide([
        ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams)),
        repositoryLabelProjectionReaderLayer,
        appIdentityKind,
      ]),
    ),
);
