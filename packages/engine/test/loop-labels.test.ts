// @module-tag timing
import { testEffectsLayer } from "./label-writer.ts";
import { testEffects, labelApply } from "./label-writer.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  type AttemptFailure,
  BlockedFailure,
  GitHubPushFailure,
  InfraFailure,
  QuestionFailure,
} from "@usine/core/attempt/failure";
import { SalvageRetained } from "@usine/core/attempt/salvage";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { LoopLabelChange, type LoopStageMoment, LoopName } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { StepCompletion } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Schedule,
  Scope,
} from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { runIdFor } from "../src/engine/submission.ts";
import { EffectApplications, EffectRunner, LoopEffects } from "../src/effects/effects.ts";
import { EffectRefusedError } from "@usine/core/effect";
import { StepExecutor } from "../src/step-executor.ts";
import { savedSettings, TriggerRecheck } from "../src/trigger-condition.ts";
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
} satisfies Record<LoopStageMoment, LoopLabelChange>;
const momentOf = (change: LoopLabelChange) =>
  (["start", "question", "blocked"] as const).find(
    (moment) => jsonKey(declared[moment]) === jsonKey(change),
  );

const githubItem = (number: number) => jsonKey(["github", "basaltbytes/usine", number]);

/**
 * Returns the label writer of a Loop that declares `declared`, which appends each change to `log`
 * and fails the first `failures` writes.
 */
const writerLayer = (log: Ref.Ref<ReadonlyArray<string>>, failures = 0) =>
  Layer.effect(
    LoopEffects,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(failures);
      return testEffects({
        declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
        outcomes: () => Effect.succeedNone,
        onGreen: () => Effect.succeedNone,
        apply: labelApply((_repository, item, change) =>
          Effect.gen(function* () {
            const fail = yield* Ref.modify(remaining, (left) => [left > 0, Math.max(0, left - 1)]);
            if (fail)
              return yield* EffectRefusedError.make({
                message: "GitHub returned 502",
              });
            yield* Ref.update(log, (entries) => [...entries, `${momentOf(change)}:${item}`]);
          }),
        ),
      });
    }),
  );

/** The scripted `StepExecutor` that runs `plans`, one of whose methods a test replaces. */
const scriptedExecutor = (plans: Ref.Ref<ReadonlyArray<AttemptPlan>>) =>
  plans.pipe(
    executorLayer,
    Layer.build,
    Effect.map((services) => Context.get(services, StepExecutor)),
  );

/** The scripted `StepExecutor` with no plans, whose `execute` a test replaces. */
const unscriptedExecutor = Ref.make<ReadonlyArray<AttemptPlan>>([]).pipe(
  Effect.flatMap(scriptedExecutor),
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
    writerLayer(log, failures),
  );

/**
 * Returns the labels of an Item that starts with the trigger label `ready-for-agent`, with the
 * trigger condition and label writer that read and change them. The writer appends each change to
 * `log` and, after GitHub applies the question change, runs `afterQuestion` before it returns.
 * `poll` submits the Item while it has the trigger label and revokes it otherwise.
 */
const labeledItem = Effect.fn("test.labeledItem")(function* (
  log: Ref.Ref<ReadonlyArray<string>>,
  afterQuestion: Effect.Effect<void>,
) {
  const trigger = label("ready-for-agent");
  const item = githubItem(30);
  const labels = yield* Ref.make<ReadonlySet<string>>(new Set([trigger]));
  // A queued Event opens a Run only if the Item still has the trigger label.
  const condition = conditionLayer((queued) =>
    Ref.get(labels).pipe(
      Effect.map((current) =>
        current.has(trigger)
          ? TriggerRecheck.Matches({ settings: savedSettings(queued) })
          : TriggerRecheck.NoLongerMatches(),
      ),
    ),
  );
  const writer = testEffectsLayer({
    declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
    outcomes: () => Effect.succeedNone,
    onGreen: () => Effect.succeedNone,
    apply: labelApply((_repository, _item, change) =>
      Effect.gen(function* () {
        yield* Ref.update(labels, (current) => {
          const next = new Set(current);
          for (const added of change.add) next.add(added);
          for (const removed of change.remove) next.delete(removed);
          return next;
        });
        yield* Ref.update(log, (entries) => [
          ...entries,
          `+[${change.add.join()}] -[${change.remove.join()}]`,
        ]);
        if (momentOf(change) === "question") yield* afterQuestion;
      }),
    ),
  });
  const poll = (engine: RunEngine["Service"], number: number) =>
    Ref.get(labels).pipe(
      Effect.flatMap((current) =>
        current.has(trigger)
          ? engine.submit(submission({ number, item })).pipe(Effect.map(({ _tag }) => _tag))
          : engine
              .revoke(LoopName.make("review"), ItemKey.make(item))
              .pipe(Effect.as("Revoked" as const)),
      ),
    );
  return { trigger, item, labels, condition, writer, poll } as const;
});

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
            const records = yield* EffectApplications;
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
          const logged4 = yield* Ref.get(log).pipe(
            Effect.repeat({ until: (entries) => entries.includes("agent"), schedule: polling }),
          );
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
          const records = yield* EffectApplications;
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
          const needs = yield* records.failures;
          assert.deepStrictEqual(needs, []);
          const [inline] = yield* records.history([refused.id]);
          assert(inline?.state === "failed");
          const runner = yield* EffectRunner;
          const denied = yield* Effect.flip(runner.retry(claimed.runId, inline.applicationId));
          assert(denied._tag === "EffectNotRetryable");
          assert.strictEqual(denied.state, "failed");
          const failed = yield* records.failed([refused.id, started.id]);
          assert.deepStrictEqual(
            failed.map(({ attemptId, moment, failure }) => ({ attemptId, moment, failure })),
            [
              {
                attemptId: refused.id,
                moment: "start",
                failure: "GitHub returned 502",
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
          LoopEffects,
          Effect.gen(function* () {
            const writes = yield* Ref.make(0);
            return testEffects({
              declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
              outcomes: () => Effect.succeedNone,
              onGreen: () => Effect.succeedNone,
              apply: labelApply(() =>
                Ref.getAndUpdate(writes, (count) => count + 1).pipe(
                  Effect.flatMap((count) =>
                    count === 0
                      ? Effect.void
                      : Effect.fail(
                          EffectRefusedError.make({
                            message: "Label not found",
                          }),
                        ),
                  ),
                ),
              ),
            });
          }),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* EffectApplications;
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
            [{ moment: "question", failure: "Label not found" }],
          );
        }).pipe(
          Effect.provide(
            engineLayer(directory, executorLayer(plans), conditionLayer(stillMatches), failing),
          ),
        );
      }),
    ),
  );

  it.live(
    "suppresses the Item after a question whose change adds the trigger label back, though the Loop last saw it not matching",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const release = yield* Deferred.make<void>();
          const question = QuestionFailure.make({ question: "Which transport?" });
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            agentRuns(log, Deferred.await(release).pipe(Effect.andThen(question))),
            agentRuns(log),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const item = githubItem(20);
            const asked = yield* engine.submit(submission({ number: 20, item }));
            assert(asked._tag === "Claimed");
            yield* Ref.get(log).pipe(
              Effect.repeat({ until: (entries) => entries.includes("agent"), schedule: polling }),
            );
            // A poll during the Attempt sees the Item without the trigger label that the start
            // change removed.
            yield* engine.revoke(LoopName.make("review"), ItemKey.make(item));
            yield* Deferred.succeed(release, undefined);
            yield* waitFor(engine, asked.runId, ({ run }) => run.state._tag === "Failed");
            const logged = yield* Ref.get(log);
            assert.deepStrictEqual(logged, ["start:20", "agent", "question:20"]);

            // The first state after the question change has the trigger label again.
            const relabeled = yield* engine.submit(submission({ number: 21, item }));
            assert.strictEqual(relabeled._tag, "Suppressed");
            const unchanged = yield* Ref.get(log);
            assert.deepStrictEqual(unchanged, ["start:20", "agent", "question:20"]);

            // The operator's answer changes the Item, so the Loop runs again.
            const answered = yield* engine.submit(submission({ number: 22, item }));
            assert(answered._tag === "Claimed");
            yield* waitFor(engine, answered.runId, ({ run }) => run.state._tag === "Succeeded");
            const rerun = yield* Ref.get(log);
            assert.deepStrictEqual(rerun.slice(3), ["start:20", "agent"]);
          }).pipe(Effect.provide(runtime(directory, plans, log)));
        }),
      ),
  );

  it.live("applies the start change once to an Attempt reattached after a restart", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const executions = yield* Ref.make(0);
        const live = yield* Ref.make<ReadonlySet<string>>(new Set());
        const executor = Layer.succeed(StepExecutor)({
          workers: Effect.succeed([WorkerName.make("local")]),
          isLive: (attemptId) => Ref.get(live).pipe(Effect.map((ids) => ids.has(attemptId))),
          outcome: () => Effect.succeedNone,
          recover: () => Effect.succeed("found" as const),
          intervene: () => Effect.void,
          interrupt: () => Effect.void,
          occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
          sweep: Effect.void,
          discard: () => Effect.void,
          reserve: () =>
            Effect.succeed({
              worker: WorkerName.make("local"),
              kind: "local",
              release: Effect.void,
            }),
          // The first execution never returns, so its parent task is live when the runtime closes.
          execute: (execution, io) =>
            Ref.updateAndGet(executions, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Ref.update(live, (ids) => new Set([...ids, execution.attempt.id])).pipe(
                      Effect.andThen(Effect.never),
                    )
                  : io.checkoutAcquired.pipe(
                      Effect.as(StepCompletion.fromResult(stepResult("reattached"))),
                    ),
              ),
            ),
        });
        const layer = engineLayer(
          directory,
          executor,
          conditionLayer(stillMatches),
          writerLayer(log),
        );

        const firstScope = yield* Scope.make();
        const firstServices = yield* Scope.provide(Layer.build(layer), firstScope);
        const first = Context.get(firstServices, RunEngine);
        const claimed = yield* first.submit(submission({ number: 23, item: githubItem(23) }));
        assert(claimed._tag === "Claimed");
        yield* Ref.get(executions).pipe(
          Effect.repeat({ until: (count) => count === 1, schedule: Schedule.spaced("10 millis") }),
        );
        yield* Scope.close(firstScope, Exit.void);

        const secondScope = yield* Scope.make();
        const secondServices = yield* Scope.provide(Layer.build(layer), secondScope);
        const second = Context.get(secondServices, RunEngine);
        const finished = yield* waitFor(
          second,
          claimed.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        const [attempt] = finished.attempts;
        assert(attempt !== undefined && finished.attempts.length === 1);
        assert(Option.isSome(attempt.reattachedAt));
        const ran = yield* Ref.get(executions);
        assert.strictEqual(ran, 2);
        const logged = yield* Ref.get(log);
        assert.deepStrictEqual(logged, ["start:23"]);
        yield* Scope.close(secondScope, Exit.void);
      }),
    ),
  );
  it.live(
    "suppresses the Item after a refused question change, though the Loop last saw it not matching",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const release = yield* Deferred.make<void>();
          const question = QuestionFailure.make({ question: "Which transport?" });
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            agentRuns(log, Deferred.await(release).pipe(Effect.andThen(question))),
          ]);
          // GitHub applies the added label, then refuses a later request of the change.
          const refusing = testEffectsLayer({
            declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
            outcomes: () => Effect.succeedNone,
            onGreen: () => Effect.succeedNone,
            apply: labelApply((_repository, item, change) =>
              Ref.update(log, (entries) => [...entries, `${momentOf(change)}:${item}`]).pipe(
                Effect.andThen(
                  momentOf(change) === "question"
                    ? Effect.fail(
                        EffectRefusedError.make({
                          message: "GitHub returned 502",
                        }),
                      )
                    : Effect.void,
                ),
              ),
            ),
          });
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const records = yield* EffectApplications;
            const item = githubItem(24);
            const asked = yield* engine.submit(submission({ number: 24, item }));
            assert(asked._tag === "Claimed");
            yield* Ref.get(log).pipe(
              Effect.repeat({ until: (entries) => entries.includes("agent"), schedule: polling }),
            );
            yield* engine.revoke(LoopName.make("review"), ItemKey.make(item));
            yield* Deferred.succeed(release, undefined);
            const failed = yield* waitFor(
              engine,
              asked.runId,
              ({ run }) => run.state._tag === "Failed",
            );
            const refused = yield* records.failed(failed.attempts.map(({ id }) => id));
            assert.deepStrictEqual(
              refused.map(({ moment, failure }) => ({ moment, failure })),
              [{ moment: "question", failure: "GitHub returned 502" }],
            );

            const relabeled = yield* engine.submit(submission({ number: 25, item }));
            assert.strictEqual(relabeled._tag, "Suppressed");
            const logged = yield* Ref.get(log);
            assert.deepStrictEqual(logged, ["start:24", "agent", "question:24"]);
          }).pipe(
            Effect.provide(
              engineLayer(directory, executorLayer(plans), conditionLayer(stillMatches), refusing),
            ),
          );
        }),
      ),
  );

  it.live("changes no labels for a question that the Run doesn't record after a refused push", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<string>>([]);
        const pushFailure = GitHubPushFailure.make({
          repository: submission({ number: 26 }).repository,
          ref: "refs/heads/usine/salvage/review/26",
          message: "GitHub refused the push (HTTP 403).",
        });
        const executor = Layer.succeed(StepExecutor)({
          ...(yield* unscriptedExecutor),
          execute: (_, io) =>
            io
              .salvage(
                SalvageRetained.make({
                  path: "/checkout",
                  commit: Option.some(CommitSha.make("b".repeat(40))),
                  message: pushFailure.message,
                  pushFailure: Option.some(pushFailure),
                }),
              )
              .pipe(
                Effect.andThen(Ref.update(log, (entries) => [...entries, "agent"])),
                Effect.andThen(QuestionFailure.make({ question: "Which transport?" })),
              ),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* EffectApplications;
          const item = githubItem(26);
          const asked = yield* engine.submit(submission({ number: 26, item }));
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
          assert.strictEqual(outcome.value.failure._tag, "GitHubPushFailure");
          const logged = yield* Ref.get(log);
          assert.deepStrictEqual(logged, ["start:26", "agent"]);
          const [attempt] = failed.attempts;
          assert(attempt !== undefined);
          const recorded = yield* records.onItem(ItemKey.make(item), attempt.startedAt);
          assert.deepStrictEqual(
            recorded.map(({ moment }) => moment),
            ["start"],
          );
        }).pipe(
          Effect.provide(
            engineLayer(directory, executor, conditionLayer(stillMatches), writerLayer(log)),
          ),
        );
      }),
    ),
  );

  it.live(
    "reverts the question change when the operator cancels the Run during its write, so the next poll opens no Run",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const writing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const question = QuestionFailure.make({ question: "Which transport?" });
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            agentRuns(log, Deferred.await(release).pipe(Effect.andThen(question))),
            agentRuns(log),
          ]);
          // GitHub applies the question change, then the response doesn't arrive.
          const { trigger, item, labels, condition, writer, poll } = yield* labeledItem(
            log,
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never)),
          );
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const records = yield* EffectApplications;
            const asked = yield* engine.submit(submission({ number: 30, item }));
            assert(asked._tag === "Claimed");
            const runId = asked.runId;
            yield* Ref.get(log).pipe(
              Effect.repeat({ until: (entries) => entries.includes("agent"), schedule: polling }),
            );
            // The start change removed the trigger label.
            const during = yield* poll(engine, 31);
            assert.strictEqual(during, "Revoked");
            yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(writing);
            // The question change added it back, so a poll during the write queues the Item.
            const writes = yield* poll(engine, 32);
            assert.strictEqual(writes, "Queued");
            yield* engine.cancel(runId);

            const canceled = yield* engine.inspect(runId);
            assert.strictEqual(canceled.run.state._tag, "Canceled");
            const logged = yield* Ref.get(log);
            assert.deepStrictEqual(logged, [
              "+[agent-in-progress] -[ready-for-agent]",
              "agent",
              "+[ready-for-agent] -[]",
              "+[] -[ready-for-agent]",
            ]);
            const reverted = yield* Ref.get(labels);
            assert.isFalse(reverted.has(trigger));
            const [attempt] = canceled.attempts;
            assert(attempt !== undefined);
            const recorded = yield* records.onItem(ItemKey.make(item), attempt.startedAt);
            assert.deepStrictEqual(
              recorded.map(({ moment, added, removed }) => ({ moment, added, removed })),
              [
                { moment: "start", added: declared.start.add, removed: declared.start.remove },
                { moment: "question", added: [trigger], removed: [] },
                { moment: "question", added: [], removed: [trigger] },
              ],
            );

            const after = yield* poll(engine, 33);
            assert.strictEqual(after, "Revoked");
            const ran = yield* Ref.get(log);
            assert.deepStrictEqual(
              ran.filter((entry) => entry === "agent"),
              ["agent"],
            );
          }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), condition, writer)));
        }),
      ),
  );
  it.live(
    "reverts the question change when the operator's cancel commits after its write and before the Attempt finishes, so the next poll opens no Run",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const writing = yield* Deferred.make<void>();
          const written = yield* Deferred.make<void>();
          const interrupting = yield* Deferred.make<void>();
          const interrupted = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const question = QuestionFailure.make({ question: "Which transport?" });
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            agentRuns(log, Deferred.await(release).pipe(Effect.andThen(question))),
            agentRuns(log),
          ]);
          // GitHub applies the question change, and the response arrives once the test lets it.
          const { trigger, item, labels, condition, writer, poll } = yield* labeledItem(
            log,
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(written))),
          );
          // The cancel commits, then waits in `interrupt` before it stops the Run's fiber, so the
          // Attempt finishes against the canceled Run.
          const executor = Layer.succeed(StepExecutor)({
            ...(yield* scriptedExecutor(plans)),
            interrupt: (_attemptId, reason) =>
              reason === "cancel"
                ? Deferred.succeed(interrupting, undefined).pipe(
                    Effect.andThen(Deferred.await(interrupted)),
                  )
                : Effect.void,
          });
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const records = yield* EffectApplications;
            const asked = yield* engine.submit(submission({ number: 40, item }));
            assert(asked._tag === "Claimed");
            const runId = asked.runId;
            yield* Ref.get(log).pipe(
              Effect.repeat({ until: (entries) => entries.includes("agent"), schedule: polling }),
            );
            yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(writing);
            // The question change added the trigger label back, so a poll during the write
            // queues the Item.
            const writes = yield* poll(engine, 41);
            assert.strictEqual(writes, "Queued");
            const canceling = yield* Effect.forkScoped(engine.cancel(runId), {
              startImmediately: true,
            });
            yield* Deferred.await(interrupting);
            const committed = yield* engine.inspect(runId);
            assert.strictEqual(committed.run.state._tag, "Canceled");
            yield* Deferred.succeed(written, undefined);
            yield* Ref.get(log).pipe(
              Effect.repeat({
                until: (entries) => entries.includes("+[] -[ready-for-agent]"),
                schedule: polling,
              }),
            );
            yield* Deferred.succeed(interrupted, undefined);
            yield* Fiber.join(canceling);

            const canceled = yield* engine.inspect(runId);
            assert.strictEqual(canceled.run.state._tag, "Canceled");
            const logged = yield* Ref.get(log);
            assert.deepStrictEqual(logged, [
              "+[agent-in-progress] -[ready-for-agent]",
              "agent",
              "+[ready-for-agent] -[]",
              "+[] -[ready-for-agent]",
            ]);
            const reverted = yield* Ref.get(labels);
            assert.isFalse(reverted.has(trigger));
            const [attempt] = canceled.attempts;
            assert(attempt !== undefined);
            const recorded = yield* records.onItem(ItemKey.make(item), attempt.startedAt);
            assert.deepStrictEqual(
              recorded.map(({ moment, added, removed }) => ({ moment, added, removed })),
              [
                { moment: "start", added: declared.start.add, removed: declared.start.remove },
                { moment: "question", added: declared.question.add, removed: [] },
                { moment: "question", added: [], removed: [trigger] },
              ],
            );

            const after = yield* poll(engine, 42);
            assert.strictEqual(after, "Revoked");
            const ran = yield* Ref.get(log);
            assert.deepStrictEqual(
              ran.filter((entry) => entry === "agent"),
              ["agent"],
            );
          }).pipe(Effect.provide(engineLayer(directory, executor, condition, writer)));
        }),
      ),
  );
  it.live(
    "keeps the question change that a shutdown interrupted and applies it again after the restart",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<string>>([]);
          const writing = yield* Deferred.make<void>();
          const executions = yield* Ref.make(0);
          const live = yield* Ref.make<ReadonlySet<string>>(new Set());
          const question = QuestionFailure.make({ question: "Which transport?" });
          const executor = Layer.succeed(StepExecutor)({
            ...(yield* unscriptedExecutor),
            isLive: (attemptId) => Ref.get(live).pipe(Effect.map((ids) => ids.has(attemptId))),
            execute: (execution) =>
              Ref.update(executions, (count) => count + 1).pipe(
                Effect.andThen(Ref.update(live, (ids) => new Set([...ids, execution.attempt.id]))),
                Effect.andThen(question),
              ),
          });
          // The first question write applies, then the response doesn't arrive before shutdown.
          const writer = testEffectsLayer({
            declared: (_loop, moment) => Effect.succeedSome(declared[moment]),
            outcomes: () => Effect.succeedNone,
            onGreen: () => Effect.succeedNone,
            apply: labelApply((_repository, item, change) =>
              Effect.gen(function* () {
                const entry =
                  momentOf(change) ?? `+[${change.add.join()}] -[${change.remove.join()}]`;
                yield* Ref.update(log, (entries) => [...entries, `${entry}:${item}`]);
                if (
                  momentOf(change) === "question" &&
                  (yield* Deferred.succeed(writing, undefined))
                )
                  return yield* Effect.never;
              }),
            ),
          });
          const layer = engineLayer(directory, executor, conditionLayer(stillMatches), writer);

          const firstScope = yield* Scope.make();
          const firstServices = yield* Scope.provide(Layer.build(layer), firstScope);
          const first = Context.get(firstServices, RunEngine);
          const claimed = yield* first.submit(submission({ number: 27, item: githubItem(27) }));
          assert(claimed._tag === "Claimed");
          yield* Deferred.await(writing);
          yield* Scope.close(firstScope, Exit.void);
          const logged = yield* Ref.get(log);
          assert.deepStrictEqual(logged, ["start:27", "question:27"]);

          const secondScope = yield* Scope.make();
          const secondServices = yield* Scope.provide(Layer.build(layer), secondScope);
          const second = Context.get(secondServices, RunEngine);
          const failed = yield* waitFor(
            second,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          assert.strictEqual(failed.attempts.length, 1);
          const executed = yield* Ref.get(executions);
          assert.strictEqual(executed, 2);
          const relogged = yield* Ref.get(log);
          assert.deepStrictEqual(relogged, ["start:27", "question:27", "question:27"]);
          yield* Scope.close(secondScope, Exit.void);
        }),
      ),
  );
});
