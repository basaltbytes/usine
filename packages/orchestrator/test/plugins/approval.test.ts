import { assert, describe, it } from "@effect/vitest";
import { LoopFile } from "@usine/config/loop";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { Source } from "@usine/core/expression";
import { sourceItemKey } from "@usine/core/item";
import { ApprovalLabel } from "@usine/core/run/approval";
import { type SourceFailure, PluginName, StreamName } from "@usine/core/plugin";
import type { Submission } from "@usine/engine/engine";
import { type IntakeResult, Sources, type TriggerSource } from "@usine/plugin/source";
import { Effect, Layer, Option, Queue } from "effect";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import {
  instanceWith,
  pongLoop,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
} from "./support.ts";

const ping = StreamName.make("gate.ping");

/** The `pong` loop on `gate.ping`, whose approval is a condition that evaluates to false. */
const gatedLoop = LoopFile.make({ ...pongLoop(ping), approval: Source.make("false") });

/** Lets the supervisor's fibers run until each waits on something. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

const failuresOf = (plugin: string) =>
  SourceFailures.use(({ current }) => current).pipe(
    Effect.map((failures) =>
      failures.filter((failure) => failure.plugin === plugin).map(({ failure }) => failure),
    ),
  );

/**
 * Runs the `gate` plugin, whose source has `approval` and observes `pings` pings, one after the
 * other, through the intake that the supervisor gives it. Returns the submissions and the plugin's
 * failures after each ping.
 */
const observeThroughGate = (approval: TriggerSource["approval"], pings = 1) =>
  Effect.gen(function* () {
    const observed = yield* Queue.unbounded<IntakeResult>();
    const next = yield* Queue.unbounded<void>();
    const plugin = testPlugin("gate", {
      layer: Layer.succeed(Sources, {
        source: Option.some(
          testSource(
            [ping],
            (context) =>
              Effect.gen(function* () {
                yield* context.subscriptions;
                for (let count = 1; count <= pings; count++) {
                  const result = yield* context.intake.observe({
                    stream: ping,
                    repository: Option.some(repository),
                    ordinal: 0,
                    settledAt: Option.none(),
                    item: sourceItemKey(PluginName.make("gate"), [count]),
                    cycleGeneration: CycleGeneration.make(0),
                    payload: { message: `ping ${count}` },
                    changedAt: Option.none(),
                    fingerprint: [repository, `ping ${count}`],
                    revision: Option.none(),
                    loops: Option.none(),
                    revokeScope: "all",
                  });
                  yield* Queue.offer(observed, result);
                  yield* Queue.take(next);
                }
                return yield* Effect.never;
              }),
            { approval },
          ),
        ),
      }),
    });
    const instance = yield* instanceWith([gatedLoop]);
    const { layer, recorded } = supervisedRuntime([plugin], instance);
    return yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      const failures: Array<ReadonlyArray<SourceFailure>> = [];
      for (let count = 1; count <= pings; count++) {
        const result = yield* Queue.take(observed);
        assert.deepStrictEqual(result.failures, []);
        yield* settle;
        const current = yield* failuresOf("gate");
        failures.push(current);
        yield* Queue.offer(next, undefined);
      }
      const submitted: ReadonlyArray<Submission> = recorded.submitted;
      return { submitted, failures };
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const decisions = (submitted: ReadonlyArray<Submission>) =>
  submitted.map(({ approvalDecision }) =>
    Option.getOrNull(
      Option.map(approvalDecision, ({ required, basis, error, labels }) => ({
        required,
        basis,
        error,
        labels: labels.map(({ label }) => label),
      })),
    ),
  );

describe("A source's approval handler", () => {
  it.effect("holds a run that the handler requires approval for, with its reason", () =>
    Effect.gen(function* () {
      const asked: Array<readonly [string, string]> = [];
      const { submitted, failures } = yield* observeThroughGate(
        Option.some((loop, policy) => {
          asked.push([loop.name, policy]);
          return {
            required: Option.some({
              basis: "condition-error",
              error: "The gate plugin holds every ping",
            }),
            labels: [],
            askLabel: Option.none(),
          };
        }),
      );
      assert.deepStrictEqual(asked, [["pong", "false"]]);
      assert.deepStrictEqual(decisions(submitted), [
        {
          required: true,
          basis: "condition-error",
          error: "The gate plugin holds every ping",
          labels: [],
        },
      ]);
      assert.deepStrictEqual(failures, [[]]);
    }),
  );

  it.effect("saves the handler's labels with an approval that its condition decides", () =>
    Effect.gen(function* () {
      const { submitted } = yield* observeThroughGate(
        Option.some(() => ({
          required: Option.none(),
          labels: [ApprovalLabel.make({ label: "ping", actor: "pinger", actorType: "Bot" })],
          askLabel: Option.none(),
        })),
      );
      assert.deepStrictEqual(decisions(submitted), [
        { required: false, basis: "condition", error: null, labels: ["ping"] },
      ]);
    }),
  );

  it.effect("holds the run and reports a failure of the plugin when the handler throws", () =>
    Effect.gen(function* () {
      const { submitted, failures } = yield* observeThroughGate(
        Option.some(() => {
          throw new Error("the gate is jammed");
        }),
      );
      assert.deepStrictEqual(decisions(submitted), [
        {
          required: true,
          basis: "condition-error",
          error: "The approval handler of the gate plugin failed: the gate is jammed",
          labels: [],
        },
      ]);
      assert.deepStrictEqual(
        failures.map((after) => after.map(({ key, code, data }) => [key, code, data])),
        [
          [
            [
              "supervisor:handler:approval",
              "usine.plugin_handler_failed",
              { plugin: "gate", handler: "approval", reason: "the gate is jammed" },
            ],
          ],
        ],
      );
    }),
  );

  it.effect("clears the plugin's failure once the handler answers again", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { submitted, failures } = yield* observeThroughGate(
        Option.some(() => {
          calls += 1;
          if (calls === 1) throw new Error("the gate is jammed");
          return { required: Option.none(), labels: [], askLabel: Option.none() };
        }),
        2,
      );
      assert.deepStrictEqual(
        submitted.map(({ approval }) => approval),
        ["required", "none"],
      );
      assert.deepStrictEqual(
        failures.map((after) => after.map(({ key }) => key)),
        [["supervisor:handler:approval"], []],
      );
    }),
  );
});
