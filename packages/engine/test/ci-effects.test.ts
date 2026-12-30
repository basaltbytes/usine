// @module-tag timing
import { LoopEffects, EffectRunner, EffectApplications } from "../src/effects/effects.ts";
import {
  type BindingContext,
  BoundEffect,
  EffectName,
  GITHUB_LABELS,
  type EffectContext,
} from "@usine/core/effect";
import { ciLabels } from "./label-writer.ts";
import { jsonKey } from "@usine/core/json-key";
import { assert, it } from "@effect/vitest";
import { CiFailed, CiHandedOff, CiPassed } from "@usine/core/ci";
import { IssueNumber, ItemKey, PullRequestNumber, rawItemRef } from "@usine/core/item";
import { CycleLimit } from "@usine/core/cycle-budget";
import * as RunState from "@usine/core/run/state";
import { Issue, PullRequest, StepResult } from "@usine/core/step/result";
import { CycleBudgets } from "../src/cycle-budget/cycle-budget.ts";
import { DateTime, Deferred, Effect, Option, Layer } from "effect";
import { FactoryEvents } from "../src/factory-events.ts";
import { RunEngine } from "../src/engine/engine.ts";
import { Submission } from "../src/engine/submission.ts";
import {
  engineLayer,
  slottedExecutor,
  stepResult,
  submission,
  polling,
  progressTimeout,
  waitFor,
  withInstance,
} from "./support.ts";
import { head, policy, pushed, required } from "./ci-fixtures.ts";

it.live.each([1, 2])(
  "a same-loop CI fix settles the source neutrally only when admitted with a cycle limit of %s",
  (limit) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const worker = yield* slottedExecutor([
          Effect.succeed(pushed),
          Effect.succeed(stepResult("Fixed")),
        ]);
        const closed: Array<EffectContext> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(
              deferred && ["handed_off", "failed", "succeeded"].includes(moment)
                ? [
                    {
                      bound: BoundEffect.make({
                        effect: EffectName.make("fixture.close"),
                        args: {},
                        target: Option.none(),
                      }),
                      idempotent: false,
                      refusal: Option.none(),
                    },
                  ]
                : [],
            ),
          apply: (_bound, ctx) =>
            Effect.sync(() => {
              closed.push(ctx);
            }),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const source = Submission.make({
            ...required(),
            loop: policy.fixLoop,
            cycleLimit: Option.some(CycleLimit.make(limit)),
          });
          const accepted = yield* engine.submit(source);
          assert(accepted._tag === "Claimed");
          const waiting = yield* waitFor(
            engine,
            accepted.runId,
            ({ run }) => run.state._tag === "AwaitingCi",
          );
          const fix = yield* engine.submit(
            Submission.make({
              ...submission({ number: 2 }),
              loop: policy.fixLoop,
              cycleLimit: source.cycleLimit,
              ciFailureHead: Option.some(head),
            }),
          );
          assert.strictEqual(fix._tag, limit === 1 ? "CycleBlocked" : "Claimed");
          const reason = "CI failed: ci.";
          yield* engine.settleCi(
            accepted.runId,
            head,
            fix._tag === "Claimed"
              ? CiHandedOff.make({ reason, fixRunId: fix.runId })
              : CiFailed.make({ message: reason }),
          );
          const settled = yield* engine.inspect(accepted.runId);
          assert.deepStrictEqual(settled.attempts[0]?.endedAt, waiting.attempts[0]?.endedAt);
          assert(Option.isSome(settled.closedAt));
          if (fix._tag === "Claimed") {
            assert.deepStrictEqual(
              settled.run.state,
              RunState.HandedOff.make({
                reason,
                fixRunId: fix.runId,
                head,
                fixLoop: policy.fixLoop,
              }),
            );
            assert.strictEqual(RunState.operatorActions(settled.run.state).resolveFailure, false);
            assert.strictEqual(
              Option.getOrNull(settled.attempts[0]?.outcome ?? Option.none())?._tag,
              "HandedOff",
            );
            yield* engine.settleCi(
              accepted.runId,
              head,
              CiFailed.make({ message: "late observation" }),
            );
            assert.strictEqual((yield* engine.inspect(accepted.runId)).run.state._tag, "HandedOff");
            yield* waitFor(engine, fix.runId, ({ run }) => run.state._tag === "Succeeded");
            const events = yield* (yield* FactoryEvents).after(0, ["run.closed"]);
            const handoffs = events.flatMap(({ event }) =>
              event._tag === "RunClosed" && event.run.state === "HandedOff"
                ? Option.toArray(event.run.handoff)
                : [],
            );
            assert.deepStrictEqual(handoffs, [
              { fixRun: fix.runId, fixLoop: policy.fixLoop, head, reason },
            ]);
          } else {
            assert.strictEqual(settled.run.state._tag, "Failed");
            assert.strictEqual(RunState.operatorActions(settled.run.state).resolveFailure, true);
            // Red CI isn't unfinished CI, so no completion labels wait for a later green run.
            assert.strictEqual(RunState.operatorActions(settled.run.state).applyCiLabels, false);
            assert.strictEqual((yield* (yield* CycleBudgets).asks).length, 1);
          }
          yield* Effect.sync(() => closed.some(({ run }) => run.id === accepted.runId)).pipe(
            Effect.repeat({ until: Boolean, schedule: polling }),
          );
          const sourceEffects = closed.filter(({ run }) => run.id === accepted.runId);
          assert.deepStrictEqual(
            sourceEffects.map(({ moment }) => moment),
            [fix._tag === "Claimed" ? "handed_off" : "failed"],
          );
          if (fix._tag === "Claimed") {
            const [context] = sourceEffects;
            assert(context !== undefined);
            assert.deepStrictEqual(context.pullRequest, Option.some(815));
            assert.deepStrictEqual(
              Option.map(context.handoff, (handoff) => handoff.fixRun),
              Option.some(fix.runId),
            );
          }
        }).pipe(
          Effect.provide(
            FactoryEvents.layer.pipe(
              Layer.provideMerge(engineLayer(directory, worker.executor, undefined, host)),
            ),
          ),
        );
      }),
    ),
);

it.live(
  "keeps a pull request's inherited and declared change once and delivers ci_green on settlement",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const worker = yield* slottedExecutor([Effect.succeed(pushed)]);
        const change = ciLabels({ item: 815, add: ["tested"], remove: [] });
        const notified = yield* Deferred.make<EffectContext>();
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(
              moment !== "ci_green"
                ? []
                : [
                    {
                      bound: deferred
                        ? BoundEffect.make({
                            effect: EffectName.make("fixture.post"),
                            args: {},
                            target: Option.none(),
                          })
                        : change,
                      idempotent: !deferred,
                      refusal: Option.none(),
                    },
                  ],
            ),
          apply: (_, context) => Deferred.succeed(notified, context).pipe(Effect.asVoid),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const accepted = yield* engine.submit(
            Submission.make({
              ...required(),
              itemKey: ItemKey.make(jsonKey(["github", "basaltbytes/usine", 815])),
              ciOnGreen: [change],
            }),
          );
          assert(accepted._tag === "Claimed");
          const waiting = yield* waitFor(
            engine,
            accepted.runId,
            ({ run }) => run.state._tag === "AwaitingCi",
          );
          assert(waiting.run.state._tag === "AwaitingCi");
          assert.deepStrictEqual(waiting.run.state.handoff.onGreen, [change]);
          const sent = yield* Deferred.isDone(notified);
          assert.isFalse(sent);
          yield* engine.settleCi(accepted.runId, head, CiPassed.make());
          const context = yield* Deferred.await(notified).pipe(Effect.timeout(progressTimeout));
          assert.strictEqual(context.moment, "ci_green");
          assert.strictEqual(context.run.attempt, waiting.attempts[0]?.id);
          assert.deepStrictEqual(context.pullRequest, Option.some(PullRequestNumber.make(815)));
        }).pipe(Effect.provide(engineLayer(directory, worker.executor, undefined, host)));
      }),
    ),
);

it.live("records a refused CI binding once and keeps only bound changes on the wait", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const worker = yield* slottedExecutor([Effect.succeed(pushed)]);
      const change = ciLabels({ item: 815, add: ["tested"], remove: [] });
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "ci_green" && !deferred
              ? [
                  { bound: change, idempotent: true, refusal: Option.none() },
                  {
                    bound: BoundEffect.make({
                      effect: EffectName.make("fixture.guard"),
                      args: {},
                      target: Option.none(),
                    }),
                    idempotent: true,
                    refusal: Option.some("Invalid template"),
                  },
                ]
              : [],
          ),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(required());
        assert(accepted._tag === "Claimed");
        const waiting = yield* waitFor(
          engine,
          accepted.runId,
          ({ run }) => run.state._tag === "AwaitingCi",
        );
        assert(waiting.run.state._tag === "AwaitingCi");
        assert.deepStrictEqual(waiting.run.state.handoff.onGreen, [change]);
        assert.strictEqual(waiting.run.state.handoff.loopLabels, "unbound");
        const rows = yield* (yield* EffectApplications).history(
          waiting.attempts.map(({ id }) => id),
        );
        assert.deepStrictEqual(
          rows.map(({ state, failure }) => [state, failure]),
          [["unbound", "Invalid template"]],
        );
      }).pipe(Effect.provide(engineLayer(directory, worker.executor, undefined, host)));
    }),
  ),
);

const openedIssue = Issue.make({
  number: IssueNumber.make(42),
  url: new URL("https://github.com/basaltbytes/usine/issues/42"),
  title: "Follow up",
  at: DateTime.makeUnsafe("2026-08-24T12:00:00Z"),
});
it.live.each([
  {
    name: "with the opened issues for a pushed head",
    source: required(),
    facts: pushed.facts,
    state: "AwaitingCi",
    bindings: [
      { pullRequest: Option.some(PullRequestNumber.make(815)), openedIssues: [openedIssue.number] },
    ],
  },
  {
    name: "never for a pull request recorded without its head",
    source: required(),
    facts: [
      PullRequest.make({
        number: 815,
        url: new URL("https://github.com/basaltbytes/usine/pull/815"),
      }),
    ],
    state: "Failed",
    bindings: [],
  },
  {
    name: "never for a loop without a CI policy",
    source: submission({ number: 1 }),
    facts: pushed.facts,
    state: "Succeeded",
    bindings: [],
  },
])("binds ci_green changes $name", ({ source, facts, state, bindings }) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const worker = yield* slottedExecutor([
        Effect.succeed(StepResult.make({ ...pushed, facts: [...facts, openedIssue] })),
      ]);
      const bound: Array<Pick<BindingContext, "pullRequest" | "openedIssues">> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment, pullRequest, openedIssues }, deferred) =>
          Effect.sync(() => {
            if (moment === "ci_green" && !deferred) bound.push({ pullRequest, openedIssues });
            return Option.some([]);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(source);
        assert(accepted._tag === "Claimed");
        yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === state);
        assert.deepStrictEqual(bound, bindings);
      }).pipe(Effect.provide(engineLayer(directory, worker.executor, undefined, host)));
    }),
  ),
);

it.live(
  "applies a pull request's closing labels before an issue's CI changes that pull request",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const worker = yield* slottedExecutor([
          Effect.succeed(pushed),
          Effect.succeed(stepResult("Done")),
        ]);
        const pr = ItemKey.make(jsonKey(["github", "basaltbytes/usine", 815]));
        const issue = ItemKey.make(jsonKey(["github", "basaltbytes/usine", 10]));
        const labels = (key: ItemKey, item: number, label: string) =>
          BoundEffect.make({
            effect: GITHUB_LABELS,
            target: Option.some(rawItemRef(key)),
            args: { item, add: [label], remove: [] },
          });
        const changes = [labels(issue, 10, "done"), labels(pr, 815, "tested")];
        const writes: Array<[string, ItemKey]> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(
              deferred && moment === "succeeded"
                ? [{ bound: labels(pr, 815, "reviewed"), idempotent: true, refusal: Option.none() }]
                : [],
            ),
          apply: ({ target }, { moment }) =>
            Effect.sync(() => {
              if (Option.isSome(target)) writes.push([moment, target.value.key]);
            }),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const source = yield* engine.submit(
            Submission.make({ ...required(), itemKey: issue, ciOnGreen: changes }),
          );
          assert(source._tag === "Claimed");
          const wait = yield* waitFor(
            engine,
            source.runId,
            ({ run }) => run.state._tag === "AwaitingCi",
          );
          assert(wait.run.state._tag === "AwaitingCi");
          const review = yield* engine.submit(submission({ number: 2, item: pr }));
          assert(review._tag === "Claimed");
          yield* waitFor(engine, review.runId, ({ run }) => run.state._tag === "Succeeded");
          const { onGreen, pullRequest } = wait.run.state.handoff;
          yield* (yield* EffectRunner).green(wait, onGreen, "ci", pullRequest);
          assert.deepStrictEqual(writes, [
            ["succeeded", pr],
            ["ci_green", issue],
            ["ci_green", pr],
          ]);
        }).pipe(Effect.provide(engineLayer(directory, worker.executor, undefined, host)));
      }),
    ),
);
