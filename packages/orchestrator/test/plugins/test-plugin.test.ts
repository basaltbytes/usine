import { ISSUE_INSTRUCTIONS } from "../../src/trigger-submission.ts";
import { assert, describe, it } from "@effect/vitest";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { sourceItemKey } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { PluginFailures, SourceFailureReport } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { Deferred, Effect, Layer, Option } from "effect";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { sourceFailureNeeds } from "../../src/operator/source-failures.ts";
import {
  instanceWith,
  pongLoop,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
} from "./support.ts";

const ping = StreamName.make("test.ping");

describe("A test plugin", () => {
  it.effect("opens a run for its stream and shows its failure as a need", () =>
    Effect.gen(function* () {
      const delivered = yield* Deferred.make<void>();
      const plugin = testPlugin("test", {
        layer: Layer.effect(
          Sources,
          Effect.gen(function* () {
            const failures = yield* PluginFailures;
            return {
              source: Option.some(
                testSource([ping], (context) =>
                  Effect.gen(function* () {
                    const { loops, repositories } = yield* context.subscriptions;
                    assert.deepStrictEqual(
                      loops.map(({ name }) => name),
                      ["pong"],
                    );
                    for (const { repository: name } of repositories) {
                      yield* context.intake.observe({
                        stream: ping,
                        repository: Option.some(name),
                        ordinal: 0,
                        settledAt: Option.none(),
                        item: sourceItemKey(PluginName.make("test"), [name]),
                        cycleGeneration: CycleGeneration.make(0),
                        payload: { message: "ping 1" },
                        changedAt: Option.none(),
                        fingerprint: [name, "ping 1"],
                        revision: Option.none(),
                        loops: Option.none(),
                        revokeScope: "all",
                      });
                    }
                    yield* failures.replace([
                      SourceFailureReport.make({
                        key: "reach:pager.example",
                        code: "test.unreachable",
                        data: { host: "pager.example", attempts: 2 },
                        severity: "warning",
                        repository: Option.some(repository),
                        loop: Option.none(),
                        repairs: [],
                        cause: Option.none(),
                      }),
                    ]);
                    yield* Deferred.succeed(delivered, undefined);
                    return yield* Effect.never;
                  }),
                ),
              ),
            };
          }),
        ),
      });
      const instance = yield* instanceWith([pongLoop(ping)]);
      const { layer, recorded } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* Deferred.await(delivered);
        assert.deepStrictEqual(
          recorded.submitted.map(({ loop, repository: name, task }) => [loop, name, task]),
          [["pong", repository, `Answer ping 1.${ISSUE_INSTRUCTIONS}`]],
        );
        const failures = yield* SourceFailures.use(({ current }) => current);
        assert.deepStrictEqual(
          failures.map(({ plugin: name, failure }) => [name, failure.title, failure.severity]),
          [["test", "pager.example is unreachable", "warning"]],
        );
        assert.deepStrictEqual(
          sourceFailureNeeds(failures).map(({ id, failure }) => [id, failure.severity]),
          [["source-failure:test:reach:pager.example", "warning"]],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
