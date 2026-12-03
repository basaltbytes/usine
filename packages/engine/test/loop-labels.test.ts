import { assert, describe, it } from "@effect/vitest";
import {
  type AttemptFailure,
  BlockedFailure,
  InfraFailure,
  QuestionFailure,
} from "@usine/core/attempt/failure";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { LOOP_LABEL_MOMENTS, LoopLabelChange, type LoopLabelMoment } from "@usine/core/loop";
import { Deferred, Effect, Layer, Option, Ref } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { runIdFor } from "../src/engine/submission.ts";
import { LoopLabelRecords, LoopLabelWriter } from "../src/loop-labels/loop-labels.ts";
import { LoopLabelWriteError } from "../src/loop-labels/model.ts";
import {
  type AttemptPlan,
  approvalEvent,
  engineLayer,
  executorLayer,
  stepResult,
  stillMatches,
  conditionLayer,
  polling,
  submission,
  uiApproval,
  waitFor,
  withInstance,
} from "./support.ts";

const label = GitHubLabelName.make;
const declared = {
  start: LoopLabelChange.make({
    add: [label("agent-in-progress")],
    remove: [label("ready-for-agent")],
  }),
  question: LoopLabelChange.make({ add: [label("ready-for-agent")] }),
  blocked: LoopLabelChange.make({ remove: [label("agent-in-progress")] }),
} satisfies Record<LoopLabelMoment, LoopLabelChange>;
const momentOf = (change: LoopLabelChange) =>
  LOOP_LABEL_MOMENTS.find((moment) => declared[moment] === change);

const githubItem = (number: number) => jsonKey(["github", "basaltbytes/usine", number]);

/**
 * Returns the label writer of a Loop that declares `declared`, which appends each change to `log`
 * and fails the first `failures` writes.
 */
const writerLayer = (log: Ref.Ref<ReadonlyArray<string>>, failures = 0) =>
  Layer.effect(
    LoopLabelWriter,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(failures);
      return LoopLabelWriter.of({
        declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
        apply: (_repository, item, change) =>
          Effect.gen(function* () {
            const fail = yield* Ref.modify(remaining, (left) => [left > 0, Math.max(0, left - 1)]);
            if (fail) return yield* LoopLabelWriteError.make({ message: "GitHub returned 502" });
            yield* Ref.update(log, (entries) => [...entries, `${momentOf(change)}:${item}`]);
          }),
      });
    }),
  );

/** Returns a plan that logs that the Agent ran, then ends with `end`. */
const agentRuns = (
  log: Ref.Ref<ReadonlyArray<string>>,
  end: AttemptPlan = Effect.succeed(stepResult("done")),
): AttemptPlan => Ref.update(log, (entries) => [...entries, "agent"]).pipe(Effect.andThen(end));

const runtime = (
  directory: Parameters<typeof engineLayer>[0],
  plans: Ref.Ref<ReadonlyArray<AttemptPlan>>,
  log: Ref.Ref<ReadonlyArray<string>>,
  failures = 0,
) =>
  engineLayer(
    directory,
    executorLayer(plans),
    conditionLayer(stillMatches),
    undefined,
    writerLayer(log, failures),
  );

describe("Label changes that a Loop declares", () => {
  it.live(
    "applies the start change after the Attempt begins and before the Agent runs, again for a second Attempt",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const infra: AttemptFailure = InfraFailure.make({
            message: "worker unreachable",
            cause: new Error("ECONNREFUSED"),
          });
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            agentRuns(log, infra),
            agentRuns(log),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const records = yield* LoopLabelRecords;
            const claimed = yield* engine.submit(submission({ number: 1, item: githubItem(7) }));
            assert(claimed._tag === "Claimed");
            const finished = yield* waitFor(
              engine,
              claimed.runId,
              ({ run }) => run.state._tag === "Succeeded",
            );
            const logged1 = yield* Ref.get(log);
            assert.deepStrictEqual(logged1, ["start:7", "agent", "start:7", "agent"]);
            const recorded = yield* records.failed(finished.attempts.map(({ id }) => id));
            assert.deepStrictEqual(recorded, []);
            const [first] = finished.attempts;
            assert(first !== undefined);
            const applied = yield* records.onItem(ItemKey.make(githubItem(7)), first.startedAt);
            assert.deepStrictEqual(
              applied.map(({ attemptId, moment, added, removed, failure }) => ({
                attemptId,
                moment,
                added,
                removed,
                failure,
              })),
              finished.attempts.map(({ id }) => ({
                attemptId: id,
                moment: "start" as const,
                added: declared.start.add,
                removed: declared.start.remove,
                failure: Option.none(),
              })),
            );
          }).pipe(Effect.provide(runtime(directory, plans, log)));
        }),
      ),
  );

  it.live("applies no start change while the Run waits for its approval", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([agentRuns(log)]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(
            submission({ number: 2, item: githubItem(8), approval: "required" }),
          );
          assert(claimed._tag === "Claimed");
          yield* waitFor(engine, claimed.runId, ({ run }) => run.state._tag === "Waiting");
          const logged2 = yield* Ref.get(log);
          assert.deepStrictEqual(logged2, []);
          yield* engine.approve(claimed.runId, approvalEvent(2), uiApproval);
          yield* waitFor(engine, claimed.runId, ({ run }) => run.state._tag === "Succeeded");
          const logged3 = yield* Ref.get(log);
          assert.deepStrictEqual(logged3, ["start:8", "agent"]);
        }).pipe(Effect.provide(runtime(directory, plans, log)));
      }),
    ),
  );

  it.live("applies no start change to a queued Event until its own Attempt starts", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const release = yield* Deferred.make<void>();
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          agentRuns(log, Deferred.await(release).pipe(Effect.as(stepResult("first")))),
          agentRuns(log),
        ]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 3, item: githubItem(9) }));
          assert(first._tag === "Claimed");
          yield* waitFor(engine, first.runId, ({ attempts }) => attempts.length === 1);
          const next = submission({ number: 4, item: githubItem(9) });
          const queued = yield* engine.submit(next);
          assert.strictEqual(queued._tag, "Queued");
          const logged4 = yield* Ref.get(log);
          assert.deepStrictEqual(logged4, ["start:9", "agent"]);
          yield* Deferred.succeed(release, undefined);
          yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Succeeded");
          const second = yield* runIdFor(next);
          yield* engine.inspect(second).pipe(Effect.retry({ schedule: polling }));
          yield* waitFor(engine, second, ({ run }) => run.state._tag === "Succeeded");
          const logged5 = yield* Ref.get(log);
          assert.deepStrictEqual(logged5, ["start:9", "agent", "start:9", "agent"]);
        }).pipe(Effect.provide(runtime(directory, plans, log)));
      }),
    ),
  );

  it.live("applies the question and blocker changes after the Attempt ends with them", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const question = QuestionFailure.make({ question: "Which transport?" });
        const blocker = BlockedFailure.make({ message: "Main fails its gate." });
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          agentRuns(log, question),
          agentRuns(log, blocker),
        ]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const asked = yield* engine.submit(submission({ number: 5, item: githubItem(10) }));
          assert(asked._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            asked.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const outcome = failed.attempts[0]?.outcome;
          assert(
            outcome !== undefined && Option.isSome(outcome) && outcome.value._tag === "Failed",
          );
          assert.deepStrictEqual(outcome.value.failure, question);
          yield* Effect.gen(function* () {
            const done = yield* Ref.get(log);
            if (done.length < 3) return yield* Effect.fail("waiting");
          }).pipe(Effect.retry({ schedule: polling }), Effect.orDie);
          const logged6 = yield* Ref.get(log);
          assert.deepStrictEqual(logged6, ["start:10", "agent", "question:10"]);

          const blocked = yield* engine.submit(submission({ number: 6, item: githubItem(11) }));
          assert(blocked._tag === "Claimed");
          yield* waitFor(engine, blocked.runId, ({ run }) => run.state._tag === "Failed");
          yield* Effect.gen(function* () {
            const done = yield* Ref.get(log);
            if (done.length < 6) return yield* Effect.fail("waiting");
          }).pipe(Effect.retry({ schedule: polling }), Effect.orDie);
          const logged7 = yield* Ref.get(log);
          assert.deepStrictEqual(logged7.slice(3), ["start:11", "agent", "blocked:11"]);
        }).pipe(Effect.provide(runtime(directory, plans, log)));
      }),
    ),
  );

  it.live("fails the Attempt without running the Agent when GitHub refuses the start change", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([agentRuns(log)]);
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* LoopLabelRecords;
          const claimed = yield* engine.submit(submission({ number: 7, item: githubItem(12) }));
          assert(claimed._tag === "Claimed");
          const finished = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Succeeded",
          );
          const logged8 = yield* Ref.get(log);
          assert.deepStrictEqual(logged8, ["start:12", "agent"]);
          const [refused, started] = finished.attempts;
          assert(refused !== undefined && started !== undefined);
          assert(Option.isSome(refused.outcome) && refused.outcome.value._tag === "Failed");
          const failure = refused.outcome.value.failure;
          assert.strictEqual(failure._tag, "InfraFailure");
          assert.include(failure.message, "Could not apply the loop's start labels");
          assert.include(failure.message, "GitHub returned 502");
          const failed = yield* records.failed([refused.id, started.id]);
          assert.deepStrictEqual(
            failed.map(({ attemptId, moment, failure }) => ({ attemptId, moment, failure })),
            [
              {
                attemptId: refused.id,
                moment: "start",
                failure: Option.some("GitHub returned 502"),
              },
            ],
          );
        }).pipe(Effect.provide(runtime(directory, plans, log, 1)));
      }),
    ),
  );

  it.live("keeps the question and records the refused change when GitHub refuses it", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const question = QuestionFailure.make({ question: "Which transport?" });
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.gen(function* () {
            // The start change applied; the next write, the question's, fails.
            yield* Ref.update(log, (entries) => [...entries, "agent"]);
            return yield* question;
          }),
        ]);
        const failing = Layer.effect(
          LoopLabelWriter,
          Effect.gen(function* () {
            const writes = yield* Ref.make(0);
            return LoopLabelWriter.of({
              declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
              apply: () =>
                Ref.getAndUpdate(writes, (count) => count + 1).pipe(
                  Effect.flatMap((count) =>
                    count === 0
                      ? Effect.void
                      : Effect.fail(LoopLabelWriteError.make({ message: "Label not found" })),
                  ),
                ),
            });
          }),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* LoopLabelRecords;
          const claimed = yield* engine.submit(submission({ number: 8, item: githubItem(13) }));
          assert(claimed._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const [attempt] = failed.attempts;
          assert(attempt !== undefined);
          assert(Option.isSome(attempt.outcome) && attempt.outcome.value._tag === "Failed");
          assert.deepStrictEqual(attempt.outcome.value.failure, question);
          const refused = yield* records
            .failed([attempt.id])
            .pipe(Effect.repeat({ until: (found) => found.length > 0, schedule: polling }));
          assert.deepStrictEqual(
            refused.map(({ moment, failure }) => ({ moment, failure })),
            [{ moment: "question", failure: Option.some("Label not found") }],
          );
        }).pipe(
          Effect.provide(
            engineLayer(
              directory,
              executorLayer(plans),
              conditionLayer(stillMatches),
              undefined,
              failing,
            ),
          ),
        );
      }),
    ),
  );
});
