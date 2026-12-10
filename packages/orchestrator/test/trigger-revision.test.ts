import { Harness } from "@usine/core/agent/brain";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { assert, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { ConfigParser } from "@usine/config/parser";
import { LoadedInstance } from "@usine/config/instance";
import { RunId } from "@usine/core/run";
import { StreamName } from "@usine/core/plugin";
import { Claimed, type Submission } from "@usine/engine/engine";
import { Effect, Layer, Schema } from "effect";
import { gitHubObservation } from "../src/plugins/bundled/github/observation.ts";
import { gitHubHandlers, gitHubPlugin } from "../src/plugins/bundled/github/source.ts";
import { TriggerIntakes } from "../src/plugins/intake/intake.ts";
import { gitHubItemKey } from "../src/polling/repository-sync.ts";
import { emptyCycleBudgets } from "./support/polling.ts";
import { intakeTestLayer, unusedRunEngine } from "./support/intake.ts";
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
      const submissions: Array<Submission> = [];
      const runs = unusedRunEngine({
        submit: (submission) =>
          Effect.sync(() => {
            submissions.push(submission);
            return Claimed.make({
              eventId: submission.event.id,
              runId: RunId.make(submission.event.id),
            });
          }),
      });
      // Hands one state of item 63 to the GitHub source's intake.
      const observe = (contentHash: string, payload: Schema.JsonObject) =>
        Effect.gen(function* () {
          const intake = (yield* TriggerIntakes).make(gitHubPlugin, gitHubHandlers("app"), {
            instance,
            paused: new Set(),
          });
          const observation = yield* gitHubObservation(
            repository.name,
            {
              stream: StreamName.make(source),
              item: gitHubItemKey(repository.name, 63),
              number: 63,
              contentHash,
              payload,
            },
            CycleGeneration.make(0),
          );
          return yield* intake.observe(observation);
        }).pipe(Effect.provide(intakeTestLayer({ budgets: emptyCycleBudgets, runs })));
      const updatedAt = "2026-12-01T10:00:00Z";
      for (const digit of ["a", "b"]) {
        const sha = digit.repeat(40);
        yield* observe(
          digit.repeat(64),
          source === "github.pr"
            ? { number: 63, updatedAt, headRefOid: sha }
            : { number: 63, updatedAt },
        );
        assert.strictEqual(submissions.at(-1)?.revision, source === "github.pr" ? sha : "HEAD");
      }
      assert.strictEqual(submissions.length, 2);
      assert.notStrictEqual(submissions[0]?.event.id, submissions[1]?.event.id);
      if (source === "github.pr") {
        const error = yield* observe("c".repeat(64), {
          number: 63,
          updatedAt,
          headRefOid: "missing-head",
        }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "InvalidGitHubResponseError");
        assert.strictEqual(submissions.length, 2);
      }
    }).pipe(Effect.provide([ConfigParser.layer.pipe(Layer.provideMerge(celWithStreams))])),
);
