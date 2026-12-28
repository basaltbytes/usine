// @module-tag timing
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
import type { InstanceDirectory } from "@usine/core/instance";
import { OperatorLogin } from "@usine/core/operator";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { type LoopLabelChange, LoopOutcome, OutcomeName } from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { StepCompletion } from "@usine/core/step/result";
import { Context, Deferred, Effect, Fiber, Layer, Option, Ref, Result } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { decideOutcome } from "../src/engine/outcome.ts";
import { EffectApplications, LoopEffects } from "../src/effects/effects.ts";
import { BoundEffect, EffectName, EffectRefusedError } from "@usine/core/effect";
import { RunDatabase } from "../src/database/database.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { effectApplications } from "../src/database/schema.ts";
import { StepExecutor } from "../src/step-executor.ts";
import {
  type AttemptPlan,
  conditionLayer,
  engineLayer,
  executorLayer,
  polling,
  progressTimeout,
  startEngine,
  stepResult,
  stillMatches,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const label = GitHubLabelName.make;
const outcomes = {
  passed: LoopOutcome.make({
    when: "You posted the review and it has no blocking finding.",
    add: [label("ready-to-merge")],
    remove: [label("agent-review-findings")],
  }),
  findings: LoopOutcome.make({
    when: "You posted a review with at least one blocking finding.",
    add: [label("agent-review-findings")],
  }),
  "head-moved": LoopOutcome.make({
    when: "The pull request's head is no longer the commit you were asked to review.",
    add: [label("ready-for-review")],
  }),
};

const names = [
  OutcomeName.make("passed"),
  OutcomeName.make("findings"),
  OutcomeName.make("head-moved"),
] as const;

const githubItem = (number: number) => jsonKey(["github", "basaltbytes/usine", number]);

describe("decideOutcome", () => {
  it("picks the outcome that the report's marker names", () => {
    const decision = decideOutcome(outcomes, "[usine:outcome findings]\nTwo findings.", "implied");
    assert(Option.isSome(decision));
    assert.deepStrictEqual(decision.value.outcomes, names);
    assert(Result.isSuccess(decision.value.picked));
    assert.strictEqual(decision.value.picked.success.name, "findings");
    assert.strictEqual(decision.value.picked.success.by, "marker");
  });

  it("picks no outcome for a report without a marker and names the loop's outcomes", () => {
    const decision = decideOutcome(outcomes, "Posted the review.", "implied");
    assert(Option.isSome(decision) && Result.isFailure(decision.value.picked));
    assert.strictEqual(decision.value.picked.failure.reason, "unmarked");
    const { message } = decision.value.picked.failure.failure;
    assert.include(message, "passed, findings, and head-moved");
    assert.include(message, "[usine:outcome passed]");
  });

  it("picks no outcome for a name that the loop doesn't declare", () => {
    const decision = decideOutcome(outcomes, "[usine:outcome approved] Looks good.", "implied");
    assert(Option.isSome(decision) && Result.isFailure(decision.value.picked));
    assert.strictEqual(decision.value.picked.failure.reason, "undeclared");
    const { message } = decision.value.picked.failure.failure;
    assert.include(message, '"approved"');
    assert.include(message, "passed, findings, and head-moved");
  });

  it("picks a loop's only outcome without a marker", () => {
    const decision = decideOutcome(
      { done: LoopOutcome.make({ when: "Done." }) },
      "Finished.",
      "implied",
    );
    assert(Option.isSome(decision) && Result.isSuccess(decision.value.picked));
    assert.strictEqual(decision.value.picked.success.name, "done");
    assert.strictEqual(decision.value.picked.success.by, "only-outcome");
  });

  it("picks no outcome without a marker when the marker is required, even for one outcome", () => {
    const decision = decideOutcome(
      { done: LoopOutcome.make({ when: "Done." }) },
      "Finished.",
      "required",
    );
    assert(Option.isSome(decision) && Result.isFailure(decision.value.picked));
    assert.strictEqual(decision.value.picked.failure.reason, "unmarked");
  });

  it("returns None for a loop without outcomes", () => {
    decideOutcome({}, "[usine:outcome passed]", "implied").pipe(Option.isNone, assert);
  });
});

/**
 * Returns the label writer of a Loop that declares `declared`, `outcomes` unless a test changes
 * it, which appends each applied change to `log` and fails the first `failures` writes.
 */
const writerLayer = (
  log: Ref.Ref<ReadonlyArray<LoopLabelChange>>,
  failures = 0,
  declared: Effect.Effect<Record<string, LoopOutcome>> = Effect.succeed(outcomes),
) =>
  Layer.effect(
    LoopEffects,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(failures);
      return testEffects({
        declared: () => Effect.succeedNone,
        outcomes: () => Effect.asSome(declared),
        onGreen: () => Effect.succeedNone,
        apply: labelApply((_repository, _item, change) =>
          Effect.gen(function* () {
            const fail = yield* Ref.modify(remaining, (left) => [left > 0, Math.max(0, left - 1)]);
            if (fail)
              return yield* EffectRefusedError.make({
                message: "GitHub returned 502",
              });
            yield* Ref.update(log, (entries) => [...entries, change]);
          }),
        ),
      });
    }),
  );

const changeOf = (name: keyof typeof outcomes) => ({
  add: outcomes[name].add,
  remove: outcomes[name].remove,
});

/** Returns the plan of one Attempt that ends with `report`. */
const reporting = (report: string): ReadonlyArray<AttemptPlan> => [
  Effect.succeed(stepResult(report)),
];

const run = <A, E>(
  attempts: ReadonlyArray<AttemptPlan>,
  failures: number,
  test: (
    log: Ref.Ref<ReadonlyArray<LoopLabelChange>>,
  ) => Effect.Effect<A, E, RunEngine | EffectApplications>,
  declared?: Effect.Effect<Record<string, LoopOutcome>>,
) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
      const plans = yield* Ref.make(attempts);
      return yield* test(log).pipe(
        Effect.provide(
          engineLayer(
            directory,
            executorLayer(plans),
            conditionLayer(stillMatches),
            writerLayer(log, failures, declared),
          ),
        ),
      );
    }),
  );

describe("Outcomes that a Loop declares", () => {
  it.live("applies the labels of the report's outcome and succeeds with it", () =>
    run(
      reporting("[usine:outcome findings]\nPosted a review with two blocking findings."),
      0,
      (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* EffectApplications;
          const claimed = yield* engine.submit(submission({ number: 1, item: githubItem(7) }));
          assert(claimed._tag === "Claimed");
          const finished = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Succeeded",
          );
          const changes = yield* Ref.get(log);
          assert.deepStrictEqual(
            changes.map(({ add, remove }) => ({ add, remove })),
            [changeOf("findings")],
          );
          assert.deepStrictEqual(
            Option.flatMap(finished.step.result, ({ outcome }) => outcome),
            Option.some(OutcomeName.make("findings")),
          );
          const [attempt] = finished.attempts;
          assert(attempt !== undefined);
          assert.deepStrictEqual(
            Option.flatMap(attempt.result, ({ outcome }) => outcome),
            Option.some(OutcomeName.make("findings")),
          );
          const recorded = yield* records.onItem(finished.itemKey, attempt.startedAt);
          assert.deepStrictEqual(
            recorded.map(({ moment, added }) => ({ moment, added })),
            [{ moment: "outcome" as const, added: outcomes.findings.add }],
          );
        }),
    ),
  );

  it.live(
    "fails a report without a marker, applies no label, and closes the run with the operator's pick",
    () =>
      run(reporting("Posted the review."), 0, (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 2, item: githubItem(8) }));
          assert(claimed._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const beforePick = yield* Ref.get(log);
          assert.deepStrictEqual(beforePick, []);
          const state = failed.run.state;
          assert(state._tag === "Failed");
          assert.deepStrictEqual(state.pickableOutcomes, Option.some(names));
          const [attempt] = failed.attempts;
          assert(attempt !== undefined && Option.isSome(attempt.outcome));
          const ended = attempt.outcome.value;
          assert(ended._tag === "Failed" && ended.failure._tag === "AgentFailure");
          assert.include(ended.failure.message, "passed, findings, and head-moved");
          // The failed Attempt keeps the report for the operator's pick.
          assert.deepStrictEqual(
            Option.map(attempt.result, ({ message }) => message),
            Option.some("Posted the review."),
          );

          // An outcome that the Run doesn't offer is refused.
          const refused = yield* engine
            .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("approved"), Option.none())
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "RunOperationRejectedError");

          const operator = Option.some(OperatorLogin.make("octocat"));
          yield* engine.pickOutcome(
            claimed.runId,
            attempt.id,
            OutcomeName.make("passed"),
            operator,
          );
          const picked = yield* engine.inspect(claimed.runId);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(picked.resolvedFailureAttemptId, Option.some(attempt.id));
          assert.deepStrictEqual(
            Option.flatMap(picked.step.result, ({ outcome }) => outcome),
            Option.some(OutcomeName.make("passed")),
          );
          assert.deepStrictEqual(
            (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
            [changeOf("passed")],
          );
          // The Run is closed, so a second pick is refused.
          const again = yield* engine
            .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
            .pipe(Effect.flip);
          assert.strictEqual(again._tag, "RunOperationRejectedError");
        }),
      ),
  );

  it.live("fails a report whose outcome the loop doesn't declare", () =>
    run(reporting("[usine:outcome approved]\nLooks good."), 0, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const claimed = yield* engine.submit(submission({ number: 3, item: githubItem(9) }));
        assert(claimed._tag === "Claimed");
        const failed = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const applied = yield* Ref.get(log);
        assert.deepStrictEqual(applied, []);
        const ended = Option.flatMap(
          Option.fromUndefinedOr(failed.attempts[0]),
          (attempt) => attempt.outcome,
        );
        assert(Option.isSome(ended) && ended.value._tag === "Failed");
        assert.include(ended.value.failure._tag, "AgentFailure");
        assert(ended.value.failure._tag === "AgentFailure");
        assert.include(ended.value.failure.message, '"approved"');
        assert.include(ended.value.failure.message, "passed, findings, and head-moved");
      }),
    ),
  );

  it.live("fails with the outcomes to pick when GitHub refuses the outcome's labels", () =>
    run(reporting("[usine:outcome head-moved]\nThe head moved."), 1, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const records = yield* EffectApplications;
        const claimed = yield* engine.submit(submission({ number: 4, item: githubItem(10) }));
        assert(claimed._tag === "Claimed");
        const failed = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const state = failed.run.state;
        assert(state._tag === "Failed" && Option.isSome(state.pickableOutcomes));
        const [attempt] = failed.attempts;
        assert(attempt !== undefined);
        assert.deepStrictEqual(
          Option.flatMap(attempt.result, ({ outcome }) => outcome),
          Option.some(OutcomeName.make("head-moved")),
        );
        const refused = yield* records.failed([attempt.id]);
        assert.deepStrictEqual(
          refused.map(({ moment, failure }) => ({ moment, failure })),
          [{ moment: "outcome" as const, failure: "GitHub returned 502" }],
        );
        yield* engine.pickOutcome(
          claimed.runId,
          attempt.id,
          OutcomeName.make("head-moved"),
          Option.none(),
        );
        assert.deepStrictEqual(
          (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
          [changeOf("head-moved")],
        );
        const picked = yield* engine.inspect(claimed.runId);
        assert.strictEqual(picked.run.state._tag, "Succeeded");
      }),
    ),
  );
});

/** The scripted `StepExecutor` that runs `plans`, one of whose methods a test replaces. */
const scriptedExecutor = (plans: Ref.Ref<ReadonlyArray<AttemptPlan>>) =>
  plans.pipe(
    executorLayer,
    Layer.build,
    Effect.map((services) => Context.get(services, StepExecutor)),
  );

/**
 * Returns the label writer of a Loop that declares `outcomes`, which appends each change it
 * applies to `log`. Its first write runs `first` after GitHub applies the change, then fails when
 * `refuse` is true, as when GitHub applies a change but its response is an error.
 */
const pausingWriter = (
  log: Ref.Ref<ReadonlyArray<LoopLabelChange>>,
  first: Effect.Effect<void>,
  refuse = false,
) =>
  Layer.effect(
    LoopEffects,
    Effect.gen(function* () {
      const writes = yield* Ref.make(0);
      return testEffects({
        declared: () => Effect.succeedNone,
        outcomes: () => Effect.succeedSome(outcomes),
        onGreen: () => Effect.succeedNone,
        apply: labelApply((_repository, _item, change) =>
          Effect.gen(function* () {
            yield* Ref.update(log, (entries) => [...entries, change]);
            if ((yield* Ref.getAndUpdate(writes, (count) => count + 1)) > 0) return;
            yield* first;
            if (refuse)
              return yield* EffectRefusedError.make({
                message: "GitHub returned 502",
              });
          }),
        ),
      });
    }),
  );

it.live("commits an operator pick when the request ends during the label write", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = pausingWriter(
        log,
        Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const plans = yield* Ref.make(reporting("No outcome marker"));
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const claimed = yield* engine.submit(submission({ number: 1, item: githubItem(7) }));
        assert(claimed._tag === "Claimed");
        const { runId } = claimed;
        const failed = yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Failed");
        const [attempt] = failed.attempts;
        assert(attempt !== undefined);
        const pick = yield* Effect.forkChild(
          engine.pickOutcome(runId, attempt.id, OutcomeName.make("passed"), Option.none()),
        );
        yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
        const disconnect = yield* Effect.forkChild(Fiber.interrupt(pick), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(disconnect).pipe(Effect.timeout(progressTimeout));
        const picked = yield* engine.inspect(runId);
        assert.strictEqual(picked.run.state._tag, "Succeeded");
        assert.deepStrictEqual(
          Option.flatMap(picked.step.result, ({ outcome }) => outcome),
          Option.some(OutcomeName.make("passed")),
        );
        const history = yield* (yield* EffectApplications).history([attempt.id]);
        assert.deepStrictEqual(
          history.map(({ origin, moment, state }) => [origin, moment, state]),
          [["operator", "outcome", "applied"]],
        );
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, writer)));
    }),
  ),
);

const headMoved = changeOf("head-moved");
const headMovedReverted = { add: headMoved.remove, remove: headMoved.add };

describe("Outcome labels of a success that the Run doesn't record", () => {
  it.live("reverts the outcome's labels when the operator cancels the Run during their write", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
        const writing = yield* Deferred.make<void>();
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.succeed(stepResult("[usine:outcome head-moved]\nThe head moved.")),
        ]);
        // GitHub applies the outcome's labels, then the response doesn't arrive.
        const sent: Array<string> = [];
        const labels = pausingWriter(
          log,
          Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never)),
        );
        const writer = Layer.effect(
          LoopEffects,
          Effect.map(LoopEffects, (inline) =>
            LoopEffects.of({
              ...inline,
              declared: (run, context, deferred) =>
                deferred
                  ? Effect.succeedSome([
                      {
                        bound: BoundEffect.make({
                          effect: EffectName.make("fixture.post"),
                          args: {},
                          target: Option.none(),
                        }),
                        refusal: Option.none(),
                        idempotent: false,
                      },
                    ])
                  : inline.declared(run, context, deferred),
              apply: (bound, context, inverse) =>
                bound.effect === "fixture.post"
                  ? Effect.sync(() => {
                      sent.push(context.moment);
                    })
                  : inline.apply(bound, context, inverse),
            }),
          ),
        ).pipe(Layer.provide(labels));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 5, item: githubItem(11) }));
          assert(claimed._tag === "Claimed");
          yield* Deferred.await(writing);
          yield* engine.cancel(claimed.runId);

          const canceled = yield* engine.inspect(claimed.runId);
          assert.strictEqual(canceled.run.state._tag, "Canceled");
          yield* Effect.sync(() => sent.includes("canceled")).pipe(
            Effect.repeat({ until: Boolean, schedule: polling }),
          );
          assert.deepStrictEqual(sent, ["start", "canceled"]);
          assert.deepStrictEqual(
            (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
            [headMoved, headMovedReverted],
          );
        }).pipe(
          Effect.provide(
            engineLayer(directory, executorLayer(plans), conditionLayer(stillMatches), writer),
          ),
        );
      }),
    ),
  );

  it.live.each([
    { name: "applied", refuse: false },
    { name: "refused", refuse: true },
  ])(
    "reverts $name outcome labels when the operator's cancel commits after their write and before the Attempt finishes",
    ({ refuse }) =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
          const writing = yield* Deferred.make<void>();
          const written = yield* Deferred.make<void>();
          const interrupting = yield* Deferred.make<void>();
          const interrupted = yield* Deferred.make<void>();
          const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
            Effect.succeed(stepResult("[usine:outcome head-moved]\nThe head moved.")),
          ]);
          // GitHub applies the outcome's labels, and the response arrives once the test lets it.
          const writer = pausingWriter(
            log,
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(written))),
            refuse,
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
            const claimed = yield* engine.submit(submission({ number: 6, item: githubItem(12) }));
            assert(claimed._tag === "Claimed");
            yield* Deferred.await(writing);
            const canceling = yield* Effect.forkScoped(engine.cancel(claimed.runId), {
              startImmediately: true,
            });
            yield* Deferred.await(interrupting);
            const committed = yield* engine.inspect(claimed.runId);
            assert.strictEqual(committed.run.state._tag, "Canceled");
            yield* Deferred.succeed(written, undefined);
            yield* Ref.get(log).pipe(
              Effect.repeat({ until: (entries) => entries.length > 1, schedule: polling }),
            );
            yield* Deferred.succeed(interrupted, undefined);
            yield* Fiber.join(canceling);

            const canceled = yield* engine.inspect(claimed.runId);
            assert.strictEqual(canceled.run.state._tag, "Canceled");
            assert.deepStrictEqual(
              (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
              [headMoved, headMovedReverted],
            );
          }).pipe(
            Effect.provide(engineLayer(directory, executor, conditionLayer(stillMatches), writer)),
          );
        }),
      ),
  );

  it.live("changes no labels for a success that a refused push fails", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
        const pushFailure = GitHubPushFailure.make({
          repository: submission({ number: 7 }).repository,
          ref: "refs/heads/usine/salvage/review/7",
          message: "GitHub refused the push (HTTP 403).",
        });
        const executor = Layer.succeed(StepExecutor)({
          ...(yield* Ref.make<ReadonlyArray<AttemptPlan>>([]).pipe(
            Effect.flatMap(scriptedExecutor),
          )),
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
                Effect.as(
                  StepCompletion.fromResult(
                    stepResult("[usine:outcome passed]\nNo blocking finding."),
                  ),
                ),
              ),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 7, item: githubItem(13) }));
          assert(claimed._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const ended = failed.attempts[0]?.outcome;
          assert(ended !== undefined && Option.isSome(ended) && ended.value._tag === "Failed");
          assert.strictEqual(ended.value.failure._tag, "GitHubPushFailure");
          const written = yield* Ref.get(log);
          assert.deepStrictEqual(written, []);
        }).pipe(
          Effect.provide(
            engineLayer(directory, executor, conditionLayer(stillMatches), writerLayer(log)),
          ),
        );
      }),
    ),
  );
});

/** Waits for the Run `runId` to fail and returns its latest Attempt. */
const failedAttempt = Effect.fn("test.failedAttempt")(function* (
  engine: RunEngine["Service"],
  runId: Parameters<RunEngine["Service"]["inspect"]>[0],
) {
  const failed = yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Failed");
  const attempt = failed.attempts.at(-1);
  assert(attempt !== undefined);
  return { failed, attempt };
});

/**
 * Returns a `LoopEffects` that declares one comment for `moment`, which `apply` posts. Each
 * declaration reads `idempotent`.
 */
const commentsOn = (
  moment: "outcome" | "question" | "blocked",
  idempotent: Effect.Effect<boolean>,
  apply: LoopEffects["Service"]["apply"],
) =>
  Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    outcomes: () => Effect.succeedSome(outcomes),
    declared: (_run, context, deferred) =>
      Effect.map(idempotent, (current) =>
        Option.some(
          context.moment === moment && !deferred
            ? [
                {
                  bound: BoundEffect.make({
                    effect: EffectName.make("fixture.comment"),
                    target: Option.none(),
                    args: { text: "Reviewed" },
                  }),
                  idempotent: current,
                  refusal: Option.none(),
                },
              ]
            : [],
        ),
      ),
    apply,
  });

/**
 * Stops the engine while it posts the comment of an Attempt that ended with `ended`, sets the
 * comment's application to `left`, if any, as a crash leaves it, and starts the engine again. The
 * next start reattaches the Attempt if `live` is true. Otherwise, it reads the stored `ended`.
 */
const restartedDuringComment = Effect.fn("test.restartedDuringComment")(function* (
  directory: InstanceDirectory,
  options: {
    readonly moment: "outcome" | "question" | "blocked";
    readonly ended: Result.Result<StepCompletion, AttemptFailure>;
    readonly live: boolean;
    readonly left?: Partial<typeof effectApplications.$inferInsert>;
    readonly idempotentAfterRestart?: boolean;
  },
) {
  const { ended, left, live, moment } = options;
  const writing = yield* Deferred.make<void>();
  const comments = yield* Ref.make(0);
  // The first comment is posted, and the response doesn't arrive before the cut.
  const apply = () =>
    Ref.update(comments, (count) => count + 1).pipe(
      Effect.andThen(Deferred.succeed(writing, undefined)),
      Effect.flatMap((first) => (first ? Effect.never : Effect.void)),
    );
  const first = yield* startEngine(directory, () => Effect.fromResult(ended), {
    effects: commentsOn(moment, Effect.succeed(false), apply),
  });
  const claimed = yield* first.engine.submit(submission({ number: 21 }));
  assert(claimed._tag === "Claimed");
  yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
  yield* first.stop;
  if (left !== undefined)
    yield* Effect.flatMap(RunDatabase, (database) =>
      database.update(effectApplications).set(left).execute(),
    ).pipe(Effect.provide(localSqliteLayer(directory)));

  const { engine } = yield* startEngine(directory, () => Effect.fromResult(ended), {
    effects: commentsOn(moment, Effect.succeed(options.idempotentAfterRestart === true), apply),
    live,
    outcome: () => Effect.succeed(live ? Option.none() : Option.some(ended)),
  });
  const { attempts, run } = yield* waitFor(
    engine,
    claimed.runId,
    (snapshot) => snapshot.run.state._tag !== "Running",
  );
  const [attempt] = attempts;
  assert(attempt !== undefined && attempts.length === 1);
  return { attempt, comments, engine, run };
});

const passed = Result.succeed(
  StepCompletion.fromResult(stepResult("[usine:outcome passed]\nDone.")),
);

it.live.each([
  { cut: "a stop", live: true },
  { cut: "a crash", live: true, left: { state: "applying", failure: null, endedAt: null } },
  { cut: "a stop that a plugin update follows", live: false, idempotentAfterRestart: true },
] as const)(
  "after $cut during an outcome's comment, leaves the uncertain comment to the operator's pick",
  (restart) =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { attempt, comments, engine, run } = yield* restartedDuringComment(directory, {
            ...restart,
            moment: "outcome",
            ended: passed,
          });
          const afterRestart = yield* Ref.get(comments);
          assert.strictEqual(afterRestart, 1, "the restart posts no second comment");
          assert(run.state._tag === "Failed");
          assert.isTrue(Option.isSome(run.state.pickableOutcomes));

          const picked = OutcomeName.make("passed");
          yield* engine.pickOutcome(run.id, attempt.id, picked, Option.none());
          const after = yield* engine.inspect(run.id);
          assert.strictEqual(after.run.state._tag, "Succeeded");
          const afterPick = yield* Ref.get(comments);
          assert.strictEqual(afterPick, 2, "the operator chose to post it again");
        }),
      ),
    ),
);

it.live.each([
  { moment: "question", failure: QuestionFailure.make({ question: "Which transport?" }) },
  { moment: "blocked", failure: BlockedFailure.make({ message: "Main fails its gate." }) },
] as const)(
  "keeps a stored $moment result after a stop during its comment, without a second comment",
  ({ failure, moment }) =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { attempt, comments } = yield* restartedDuringComment(directory, {
            moment,
            ended: Result.fail(failure),
            live: false,
          });
          assert(Option.isSome(attempt.outcome) && attempt.outcome.value._tag === "Failed");
          assert.deepStrictEqual(attempt.outcome.value.failure, failure);
          const posted = yield* Ref.get(comments);
          assert.strictEqual(posted, 1);
        }),
      ),
    ),
);

it.live("applies an outcome's refused effect again after a crash, because it didn't apply", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { comments, run } = yield* restartedDuringComment(directory, {
          moment: "outcome",
          ended: passed,
          live: false,
          left: { failure: "GitHub returned 502" },
        });
        assert.strictEqual(run.state._tag, "Succeeded");
        const deliveries = yield* Ref.get(comments);
        assert.strictEqual(deliveries, 2);
      }),
    ),
  ),
);

describe("The operator's outcome pick", () => {
  const operator = Option.some(OperatorLogin.make("octocat"));

  it.live("refuses an Attempt that isn't the Run's latest", () =>
    run(
      [
        Effect.fail(InfraFailure.make({ message: "worker unreachable", cause: new Error("down") })),
        Effect.succeed(stepResult("Posted the review.")),
      ],
      0,
      (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 20, item: githubItem(20) }));
          assert(claimed._tag === "Claimed");
          const { failed, attempt } = yield* failedAttempt(engine, claimed.runId);
          const [earlier] = failed.attempts;
          assert(earlier !== undefined && earlier.id !== attempt.id);
          const refused = yield* engine
            .pickOutcome(claimed.runId, earlier.id, OutcomeName.make("passed"), operator)
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "RunOperationRejectedError");
          const written = yield* Ref.get(log);
          assert.deepStrictEqual(written, []);
          const after = yield* engine.inspect(claimed.runId);
          assert.strictEqual(after.run.state._tag, "Failed");
        }),
    ),
  );

  it.live("refuses a failure that the operator already resolved", () =>
    run(reporting("Posted the review."), 0, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const claimed = yield* engine.submit(submission({ number: 21, item: githubItem(21) }));
        assert(claimed._tag === "Claimed");
        const { attempt } = yield* failedAttempt(engine, claimed.runId);
        yield* engine.resolveFailure(claimed.runId, attempt.id, operator);
        const refused = yield* engine
          .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "RunOperationRejectedError");
        const written = yield* Ref.get(log);
        assert.deepStrictEqual(written, []);
        const after = yield* engine.inspect(claimed.runId);
        assert.strictEqual(after.run.state._tag, "Failed");
      }),
    ),
  );

  it.live("refuses an outcome that the Loop no longer declares, and applies no label", () =>
    Effect.gen(function* () {
      const current = yield* Ref.make<Record<string, LoopOutcome>>(outcomes);
      return yield* run(
        reporting("Posted the review."),
        0,
        (log) =>
          Effect.gen(function* () {
            const engine = yield* RunEngine;
            const claimed = yield* engine.submit(submission({ number: 22, item: githubItem(22) }));
            assert(claimed._tag === "Claimed");
            const { failed, attempt } = yield* failedAttempt(engine, claimed.runId);
            const state = failed.run.state;
            assert(state._tag === "Failed");
            assert.deepStrictEqual(state.pickableOutcomes, Option.some(names));
            // The operator removes `passed` from the Loop after the Run failed.
            yield* Ref.set(current, { findings: outcomes.findings });
            const refused = yield* engine
              .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
              .pipe(Effect.flip);
            assert.strictEqual(refused._tag, "RunOperationRejectedError");
            const written = yield* Ref.get(log);
            assert.deepStrictEqual(written, []);
            const after = yield* engine.inspect(claimed.runId);
            assert.strictEqual(after.run.state._tag, "Failed");
            assert(Option.isNone(after.resolvedFailureAttemptId));
          }),
        Ref.get(current),
      );
    }),
  );

  it.live(
    "leaves the Run failed and unresolved when GitHub refuses the picked outcome's labels",
    () =>
      run(reporting("Posted the review."), 1, (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 23, item: githubItem(23) }));
          assert(claimed._tag === "Claimed");
          const { attempt } = yield* failedAttempt(engine, claimed.runId);
          const refused = yield* engine
            .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "OutcomeLabelsRefusedError");
          assert.include(refused.message, "GitHub returned 502");
          const written = yield* Ref.get(log);
          assert.deepStrictEqual(written, []);
          const after = yield* engine.inspect(claimed.runId);
          assert.strictEqual(after.run.state._tag, "Failed");
          assert(Option.isNone(after.resolvedFailureAttemptId));
          assert(Option.isNone(after.step.result));

          // The operator picks again once GitHub accepts the labels.
          yield* engine.pickOutcome(
            claimed.runId,
            attempt.id,
            OutcomeName.make("passed"),
            operator,
          );
          const picked = yield* engine.inspect(claimed.runId);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(
            (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
            [changeOf("passed")],
          );
        }),
      ),
  );

  it.live.each([
    { next: "refuses to repeat", idempotent: false, posts: 1 },
    { next: "repeats", idempotent: true, posts: 2 },
  ])(
    "$next a delivery without a saved result that was declared with idempotent: $idempotent",
    ({ idempotent, posts }) =>
      withInstance((directory) =>
        Effect.scoped(
          Effect.gen(function* () {
            const comments = yield* Ref.make(0);
            const declared = yield* Ref.make(idempotent);
            const { engine, sql } = yield* startEngine(
              directory,
              () => Effect.succeed(StepCompletion.fromResult(stepResult("Posted the review."))),
              {
                effects: commentsOn("outcome", Ref.get(declared), () =>
                  Ref.update(comments, (count) => count + 1),
                ),
              },
            );
            const claimed = yield* engine.submit(submission({ number: 24 }));
            assert(claimed._tag === "Claimed");
            const { attempt } = yield* failedAttempt(engine, claimed.runId);
            const pick = engine
              .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
              .pipe(Effect.result);

            yield* sql`CREATE TRIGGER unavailable BEFORE UPDATE ON usine_effect_applications
              WHEN NEW.state = 'applied' BEGIN SELECT RAISE(ABORT, 'busy'); END`;
            const unsaved = yield* pick;
            assert(Result.isFailure(unsaved));
            yield* sql`DROP TRIGGER unavailable`;
            // Only the declaration of the first delivery tells whether repeating it is safe.
            yield* Ref.set(declared, true);
            const next = yield* pick;
            if (idempotent) assert(Result.isSuccess(next));
            else {
              assert(Result.isFailure(next));
              assert.strictEqual(next.failure._tag, "OutcomeLabelsRefusedError");
              assert.include(next.failure.message, "may have applied");
            }
            const posted = yield* Ref.get(comments);
            assert.strictEqual(posted, posts);
          }),
        ),
      ),
  );
});
