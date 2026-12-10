import { assert, describe, it } from "@effect/vitest";
import { ItemKey } from "@usine/core/item";
import { HostServiceName, StreamName } from "@usine/core/plugin";
import { Sources } from "@usine/plugin/source";
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { hostService } from "../../src/plugins/host-services.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { SourceFailures } from "../../src/plugins/source-failures.ts";
import {
  instanceWith,
  pingStream,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
} from "./support.ts";

/** An optional host service that only the server lends. */
class Pager extends Context.Service<Pager, { readonly page: string }>()(
  "@usine/orchestrator/test/plugins/supervisor.test/Pager",
) {}

const pager = hostService("pager", Pager, { page: "on-call" });

const failuresOf = (plugin: string) =>
  SourceFailures.use(({ current }) => current).pipe(
    Effect.map((failures) =>
      failures.filter((failure) => failure.plugin === plugin).map(({ failure }) => failure),
    ),
  );

/** Lets the forked plugins run until each waits on something. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

/** A plugin whose source completes `started` when its run starts, then runs forever. */
const startingPlugin = (name: string, started: Deferred.Deferred<void>) =>
  testPlugin(name, {
    layer: Layer.succeed(Sources, {
      source: Option.some(
        testSource([StreamName.make(`${name}.ping`)], () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ),
    }),
  });

describe("PluginSupervisor", () => {
  it.effect(
    "fails a plugin whose layer asks for an optional service it doesn't list, and starts the others",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const needy = testPlugin("needy", {
          layer: Layer.effect(
            Sources,
            Effect.gen(function* () {
              yield* Pager;
              return { source: Option.none() };
            }),
          ),
        });
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([needy, startingPlugin("steady", started)], instance, [
          pager,
        ]);
        yield* Effect.gen(function* () {
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          yield* Deferred.await(started);
          yield* settle;
          const [failure, ...others] = yield* failuresOf("needy");
          assert.deepStrictEqual(others, []);
          assert.strictEqual(failure?.code, "usine.plugin_service_undeclared");
          assert.deepStrictEqual(failure?.data, { plugin: "needy", service: "pager" });
          assert.match(
            failure?.message ?? "",
            /host service pager, which its manifest doesn't list/u,
          );
          const steadyFailures = yield* failuresOf("steady");
          assert.deepStrictEqual(steadyFailures, []);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect("lends a plugin the optional service it lists", () =>
    Effect.gen(function* () {
      const paged = yield* Deferred.make<string>();
      const listing = testPlugin<Pager>("listing", {
        uses: [HostServiceName.make("pager")],
        layer: Layer.effect(
          Sources,
          Effect.gen(function* () {
            const { page } = yield* Pager;
            return {
              source: Option.some(
                testSource([StreamName.make("listing.ping")], () =>
                  Deferred.succeed(paged, page).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            };
          }),
        ),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([listing], instance, [pager]);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        const page = yield* Deferred.await(paged);
        assert.strictEqual(page, "on-call");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("starts a source that dies again, with backoff, while another keeps delivering", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make(0);
      const deliveries = yield* Ref.make(0);
      const flaky = testPlugin("flaky", {
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("flaky.ping")], () =>
              Ref.update(starts, (count) => count + 1).pipe(Effect.andThen(Effect.die("crashed"))),
            ),
          ),
        }),
      });
      const steady = testPlugin("steady", {
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("steady.ping")], () =>
              Ref.update(deliveries, (count) => count + 1).pipe(
                Effect.andThen(Effect.sleep("1 second")),
                Effect.forever,
              ),
            ),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([flaky, steady], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const firstStarts = yield* Ref.get(starts);
        assert.strictEqual(firstStarts, 1);
        const [failure] = yield* failuresOf("flaky");
        assert.strictEqual(failure?.code, "usine.plugin_failed");
        assert.deepStrictEqual(failure?.data, {
          plugin: "flaky",
          reason: "crashed",
          retrySeconds: 1,
        });

        // The delays double: 1 second, then 2, then 4.
        for (const [advance, expected] of [
          [1, 2],
          [1, 2],
          [1, 3],
          [3, 3],
          [1, 4],
        ] as const) {
          yield* TestClock.adjust(`${advance} seconds`);
          yield* settle;
          const started = yield* Ref.get(starts);
          assert.strictEqual(started, expected);
        }
        const delivered = yield* Ref.get(deliveries);
        assert.isAtLeast(delivered, 8);
        const steadyFailures = yield* failuresOf("steady");
        assert.deepStrictEqual(steadyFailures, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("gives a typed timeout and reports a failure for a handler that never returns", () =>
    Effect.gen(function* () {
      const hanging = testPlugin("hanging", {
        streams: [{ ...pingStream("hanging.ping"), subject: "item" }],
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("hanging.ping")], () => Effect.never, {
              current: Option.some(() => Effect.never),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([hanging], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const sources = yield* TriggerSources;
        const read = yield* sources
          .current({
            stream: StreamName.make("hanging.ping"),
            repository,
            item: ItemKey.make("hanging:1"),
            observedAt: DateTime.makeUnsafe(0),
          })
          .pipe(Effect.flip, Effect.forkChild);
        yield* settle;
        yield* TestClock.adjust("5 seconds");
        const error = yield* Fiber.join(read);
        assert.strictEqual(error.reason, "timeout");
        assert.strictEqual(error.handler, "current");
        const [failure] = yield* failuresOf("hanging");
        assert.strictEqual(failure?.code, "usine.plugin_handler_failed");
        assert.deepStrictEqual(failure?.data, {
          plugin: "hanging",
          handler: "current",
          reason: "it didn't answer within 5s",
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("doesn't start a plugin whose item stream has no current handler", () =>
    Effect.gen(function* () {
      const built = yield* Ref.make(0);
      const partial = testPlugin("partial", {
        streams: [{ ...pingStream("partial.ping"), subject: "item" }],
        layer: Layer.effect(
          Sources,
          Ref.update(built, (count) => count + 1).pipe(
            Effect.as({ source: Option.some(testSource([StreamName.make("partial.ping")])) }),
          ),
        ),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([partial], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const [failure] = yield* failuresOf("partial");
        assert.strictEqual(failure?.code, "usine.plugin_refused");
        assert.match(failure?.message ?? "", /no current handler/u);
        yield* TestClock.adjust("10 minutes");
        yield* settle;
        const builds = yield* Ref.get(built);
        assert.strictEqual(builds, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
