import { assert, describe, it } from "@effect/vitest";
import { ItemKey } from "@usine/core/item";
import { MessageCode } from "@usine/core/message";
import { HostServiceName, OperationName, PluginName, StreamName } from "@usine/core/plugin";
import { Operations } from "@usine/plugin/operation";
import { CurrentItem, RefreshHint, Sources } from "@usine/plugin/source";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PluginEntries } from "@usine/config/plugin";
import {
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { CursorStore } from "@usine/engine/cursor";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { TestClock } from "effect/testing";
import { hostService } from "../../src/plugins/host/services.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { memoryCursorStore } from "../support/polling.ts";
import { lastHintAt, SourceStatus } from "../../src/plugins/source/status.ts";
import {
  instanceWith,
  pingStream,
  repository,
  supervisedRuntime,
  testPlugin,
  testSource,
  unreachableMessage,
} from "./support.ts";

/** An entry of `settings`, without secrets. */
const configured = (settings: Schema.JsonObject) => ({ settings, secrets: {} });

/** An optional host service that only the server lends. */
class Pager extends Context.Service<Pager, { readonly page: string }>()(
  "@usine/orchestrator/test/plugins/supervisor.test/Pager",
) {}

const pager = hostService("pager", Pager, { page: "on-call" });

const cursorStoreLayer = Layer.succeed(CursorStore)(memoryCursorStore().store);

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
  it.effect("refuses a missing factory listener while the other plugins start", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const plugin = { ...testPlugin("partial"), factoryEvents: ["run.closed"] as const };
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin, startingPlugin("steady", started)], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* Deferred.await(started);
        yield* settle;
        const [failure] = yield* failuresOf("partial");
        assert.strictEqual(failure?.code, "usine.plugin_refused");
        assert.match(failure?.message ?? "", /FactoryEventListener/u);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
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
        }).pipe(
          // The server's own context has the service too, as it has GitHub's: only the plugin's
          // `uses` lends it.
          Effect.provide(layer.pipe(Layer.provideMerge(Layer.succeed(Pager)({ page: "server" })))),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("tells whether a running plugin's source takes webhook deliveries", () =>
    Effect.gen(function* () {
      const quietStarted = yield* Deferred.make<void>();
      const hookStarted = yield* Deferred.make<void>();
      const hook = testPlugin("hook", {
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource(
              [StreamName.make("hook.ping")],
              () => Deferred.succeed(hookStarted, undefined).pipe(Effect.andThen(Effect.never)),
              { delivered: Option.some(() => Effect.void) },
            ),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime(
        [startingPlugin("quiet", quietStarted), hook],
        instance,
        [],
      );
      yield* Effect.gen(function* () {
        const sources = yield* TriggerSources;
        const before = yield* sources.takesDeliveries(hook.name);
        assert.deepStrictEqual(before, Option.none());
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* Deferred.await(quietStarted);
        yield* Deferred.await(hookStarted);
        yield* settle;
        const answers = yield* Effect.forEach(["quiet", "hook", "absent"], (name) =>
          sources.takesDeliveries(PluginName.make(name)),
        );
        assert.deepStrictEqual(answers, [Option.some(false), Option.some(true), Option.none()]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("builds a plugin's layer without the core's services, and starts the others", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      // The cast stands for a plugin that reads a service of the core that no manifest can list.
      const reaching = testPlugin<CursorStore>("reaching", {
        layer: Layer.effect(
          Sources,
          Effect.gen(function* () {
            yield* CursorStore;
            return { source: Option.none() };
          }),
        ),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime(
        [reaching, startingPlugin("steady", started)],
        instance,
        [],
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* Deferred.await(started);
        yield* settle;
        const [failure, ...others] = yield* failuresOf("reaching");
        assert.deepStrictEqual(others, []);
        assert.strictEqual(failure?.code, "usine.plugin_failed");
        assert.include(failure?.message ?? "", CursorStore.key);
        const steadyFailures = yield* failuresOf("steady");
        assert.deepStrictEqual(steadyFailures, []);
      }).pipe(
        // The server's context has the core's cursor store, as it has every service of the core.
        Effect.provide(layer.pipe(Layer.provideMerge(cursorStoreLayer))),
      );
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

  for (const hang of [
    { case: "never returns", current: () => Effect.never },
    {
      case: "never returns and can't be interrupted",
      current: () => Effect.uninterruptible(Effect.never),
    },
  ]) {
    it.effect(`gives a typed timeout and reports a failure for a handler that ${hang.case}`, () =>
      Effect.gen(function* () {
        const hanging = testPlugin("hanging", {
          streams: [{ ...pingStream("hanging.ping"), subject: "item" }],
          layer: Layer.succeed(Sources, {
            source: Option.some(
              testSource([StreamName.make("hanging.ping")], () => Effect.never, {
                current: Option.some(hang.current),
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
              payload: {},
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
  }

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
        // The refused plugin counts as reported, so the overview's pruning doesn't wait for it.
        const reported = yield* (yield* SourceFailures).reported;
        assert.isTrue(reported.has(partial.name));
        yield* TestClock.adjust("10 minutes");
        yield* settle;
        const builds = yield* Ref.get(built);
        assert.strictEqual(builds, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

/** Plugins that the supervisor refuses: the streams each declares, those its source serves, and why. */
const refusals = [
  {
    case: "a labels stream whose source has no labels handler",
    name: "unlabelled",
    declared: [{ ...pingStream("unlabelled.ping"), labels: true }],
    served: ["unlabelled.ping"],
    reason: "its source has no labels handler, which the stream unlabelled.ping needs",
  },
  {
    case: "a declared stream that no source serves",
    name: "unserved",
    declared: [pingStream("unserved.ping"), pingStream("unserved.pong")],
    served: ["unserved.ping"],
    reason: "it declares the stream unserved.pong, which no source serves",
  },
  {
    case: "a served stream that the manifest doesn't declare",
    name: "undeclared",
    declared: [pingStream("undeclared.ping")],
    served: ["undeclared.ping", "undeclared.pong"],
    reason: "its source serves undeclared.pong, which its manifest doesn't declare",
  },
] as const;

describe("PluginSupervisor refusals", () => {
  for (const refusal of refusals) {
    it.effect(`doesn't start a plugin with ${refusal.case}, and keeps it stopped`, () =>
      Effect.gen(function* () {
        const built = yield* Ref.make(0);
        const plugin = testPlugin(refusal.name, {
          streams: refusal.declared,
          layer: Layer.effect(
            Sources,
            Ref.update(built, (count) => count + 1).pipe(
              Effect.as({
                source: Option.some(
                  testSource(refusal.served.map((name) => StreamName.make(name))),
                ),
              }),
            ),
          ),
        });
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([plugin], instance);
        yield* Effect.gen(function* () {
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          yield* settle;
          const failures = yield* failuresOf(refusal.name);
          assert.deepStrictEqual(
            failures.map(({ code, data }) => [code, data]),
            [["usine.plugin_refused", { plugin: refusal.name, reason: refusal.reason }]],
          );
          yield* TestClock.adjust("10 minutes");
          yield* settle;
          const builds = yield* Ref.get(built);
          assert.strictEqual(builds, 1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
    );
  }
});

describe("PluginSupervisor operations", () => {
  it.effect("doesn't start a plugin that declares an operation without a handler", () =>
    Effect.gen(function* () {
      const plugin = testPlugin("partial", {
        messages: [unreachableMessage("partial.unreachable")],
        operations: [
          {
            name: OperationName.make("partial.recheck"),
            label: MessageCode.make("partial.unreachable"),
            parameters: Schema.Struct({ host: Schema.String }),
            permission: "operate",
            scope: "instance",
            confirm: false,
          },
        ],
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const failures = yield* failuresOf("partial");
        assert.deepStrictEqual(
          failures.map(({ code, data }) => [code, data]),
          [
            [
              "usine.plugin_refused",
              {
                plugin: "partial",
                reason:
                  "it declares the operation partial.recheck, which its layer has no handler for",
              },
            ],
          ],
        );
        const attached = yield* (yield* TriggerSources).attached;
        assert.isFalse(attached.has(plugin.name));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
  it.effect("doesn't start a plugin whose layer has a handler for an undeclared operation", () =>
    Effect.gen(function* () {
      const stray = OperationName.make("stray.recheck");
      const plugin = testPlugin("stray", {
        layer: Layer.merge(
          Layer.succeed(Sources, {
            source: Option.some(testSource([StreamName.make("stray.ping")])),
          }),
          Layer.succeed(Operations, {
            handlers: new Map([[stray, { run: () => Effect.die("unused") }]]),
          }),
        ),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const failures = yield* failuresOf("stray");
        assert.deepStrictEqual(
          failures.map(({ code, data }) => [code, data]),
          [
            [
              "usine.plugin_refused",
              {
                plugin: "stray",
                reason:
                  "its layer has a handler for stray.recheck, which its manifest doesn't declare",
              },
            ],
          ],
        );
        const attached = yield* (yield* TriggerSources).attached;
        assert.isFalse(attached.has(plugin.name));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("PluginSupervisor restarts", () => {
  it.effect(
    "caps the restart delay at five minutes, and returns to one second after a stable run",
    () =>
      Effect.gen(function* () {
        const starts = yield* Ref.make(0);
        // The first 11 runs stop at once; the 12th runs for five minutes before it stops.
        const flaky = testPlugin("flaky", {
          layer: Layer.succeed(Sources, {
            source: Option.some(
              testSource([StreamName.make("flaky.ping")], () =>
                Ref.updateAndGet(starts, (count) => count + 1).pipe(
                  Effect.andThen((count) =>
                    count === 12 ? Effect.sleep("5 minutes") : Effect.void,
                  ),
                  Effect.andThen(Effect.die("crashed")),
                ),
              ),
            ),
          }),
        });
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([flaky], instance);
        const retrySeconds = failuresOf("flaky").pipe(
          Effect.map((failures) => failures.map(({ data }) => data["retrySeconds"])),
        );
        yield* Effect.gen(function* () {
          yield* Effect.forkScoped((yield* PluginSupervisor).run);
          for (const delay of [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
            yield* settle;
            const announced = yield* retrySeconds;
            assert.deepStrictEqual(announced, [delay]);
            yield* TestClock.adjust(`${delay} seconds`);
          }
          yield* settle;
          const running = yield* Ref.get(starts);
          assert.strictEqual(running, 12);
          yield* TestClock.adjust("5 minutes");
          yield* settle;
          const afterStableRun = yield* retrySeconds;
          assert.deepStrictEqual(afterStableRun, [1]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect("clears the stopped failure once the plugin starts again", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make(0);
      const flaky = testPlugin("flaky", {
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("flaky.ping")], () =>
              Ref.updateAndGet(starts, (count) => count + 1).pipe(
                Effect.andThen((count) => (count === 1 ? Effect.die("crashed") : Effect.never)),
              ),
            ),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([flaky], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const stopped = yield* failuresOf("flaky");
        assert.deepStrictEqual(
          stopped.map(({ code }) => code),
          ["usine.plugin_failed"],
        );
        yield* TestClock.adjust("1 second");
        yield* settle;
        const restarted = yield* Ref.get(starts);
        assert.strictEqual(restarted, 2);
        const running = yield* failuresOf("flaky");
        assert.deepStrictEqual(running, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("clears a handler's failure once the handler answers again", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const shaky = testPlugin("shaky", {
        streams: [{ ...pingStream("shaky.ping"), subject: "item" }],
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("shaky.ping")], () => Effect.never, {
              current: Option.some(() =>
                Ref.updateAndGet(calls, (count) => count + 1).pipe(
                  Effect.andThen((count) =>
                    count === 1
                      ? Effect.die("tool unreachable")
                      : Effect.succeed(CurrentItem.Gone()),
                  ),
                ),
              ),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([shaky], instance);
      const item = {
        stream: StreamName.make("shaky.ping"),
        repository,
        item: ItemKey.make("shaky:1"),
        observedAt: DateTime.makeUnsafe(0),
        payload: {},
      };
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const sources = yield* TriggerSources;
        const error = yield* Effect.flip(sources.current(item));
        assert.strictEqual(error.reason, "defect");
        const failed = yield* failuresOf("shaky");
        assert.deepStrictEqual(
          failed.map(({ key, code, data }) => [key, code, data]),
          [
            [
              "supervisor:handler:current",
              "usine.plugin_handler_failed",
              { plugin: "shaky", handler: "current", reason: "tool unreachable" },
            ],
          ],
        );
        const answer = yield* sources.current(item);
        assert.strictEqual(answer._tag, "Gone");
        const answered = yield* failuresOf("shaky");
        assert.deepStrictEqual(answered, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("TriggerSources.current", () => {
  it.effect("interrupts the handler of a caller that is interrupted", () =>
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>();
      const finalized = yield* Deferred.make<void>();
      const stuck = testPlugin("stuck", {
        streams: [{ ...pingStream("stuck.ping"), subject: "item" }],
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("stuck.ping")], () => Effect.never, {
              current: Option.some(() =>
                Deferred.succeed(called, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(Deferred.succeed(finalized, undefined)),
                ),
              ),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([stuck], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const sources = yield* TriggerSources;
        const caller = yield* Effect.forkChild(
          sources.current({
            stream: StreamName.make("stuck.ping"),
            repository,
            item: ItemKey.make("stuck:1"),
            observedAt: DateTime.makeUnsafe(0),
            payload: {},
          }),
        );
        yield* Deferred.await(called);
        yield* Fiber.interrupt(caller);
        yield* settle;
        const done = yield* Deferred.isDone(finalized);
        assert.isTrue(done, "the handler's finalizer ran");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("TriggerSources.refresh", () => {
  it.effect("records the refresh as the plugin's last hint", () =>
    Effect.gen(function* () {
      const refreshed = yield* Ref.make(0);
      const plugin = testPlugin("hinted", {
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("hinted.ping")], () => Effect.never, {
              refresh: () => Ref.update(refreshed, (count) => count + 1),
            }),
          ),
        }),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([plugin], instance);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const status = yield* SourceStatus;
        const hintAt = status
          .report(plugin.name)
          .pipe(Effect.map((report) => Option.map(lastHintAt(report), DateTime.formatIso)));
        const before = yield* hintAt;
        assert.deepStrictEqual(before, Option.none());

        yield* TestClock.adjust("1 minute");
        const sources = yield* TriggerSources;
        yield* sources.refresh(plugin.name, RefreshHint.Repository({ repository }));
        const calls = yield* Ref.get(refreshed);
        assert.strictEqual(calls, 1);
        const after = yield* hintAt;
        assert.deepStrictEqual(after, Option.some("1970-01-01T00:01:00.000Z"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("starts a running plugin again at once with its new settings when they change", () =>
    Effect.gen(function* () {
      const Settings = Schema.Struct({ level: Schema.Int });
      const levels = yield* Ref.make<ReadonlyArray<number>>([]);
      const leveled = testPlugin("leveled", {
        settings: Settings,
        layer: Layer.effect(
          Sources,
          Effect.gen(function* () {
            const { level } = yield* PluginSettings<typeof Settings.Type>();
            return {
              source: Option.some(
                testSource([StreamName.make("leveled.ping")], () =>
                  Ref.update(levels, (seen) => [...seen, level]).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            };
          }),
        ),
      });
      const encoded = yield* SubscriptionRef.make<Schema.JsonObject>({ level: 1 });
      const settings = Layer.succeed(PluginSettingsSource, {
        settings: () => Effect.map(SubscriptionRef.get(encoded), configured),
        changes: () => Stream.map(SubscriptionRef.changes(encoded), configured),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([leveled], instance, [], undefined, settings);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const first = yield* Ref.get(levels);
        yield* SubscriptionRef.set(encoded, { level: 1 });
        yield* settle;
        const unchanged = yield* Ref.get(levels);

        yield* SubscriptionRef.set(encoded, { level: 2 });
        yield* settle;
        const changed = yield* Ref.get(levels);
        // A change of settings isn't a failure, and the restart doesn't wait for a backoff.
        const failures = yield* failuresOf("leveled");
        assert.deepStrictEqual(
          { first, unchanged, changed, failures },
          {
            first: [1],
            unchanged: [1],
            changed: [1, 2],
            failures: [],
          },
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a running plugin with its settings when the settings source ends", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make(0);
      const steady = testPlugin("steady", {
        settings: Schema.Struct({ level: Schema.Int }),
        layer: Layer.succeed(Sources, {
          source: Option.some(
            testSource([StreamName.make("steady.ping")], () =>
              Ref.update(starts, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
            ),
          ),
        }),
      });
      // The settings stream gives the settings once, then ends.
      const settings = Layer.succeed(PluginSettingsSource, {
        settings: () => Effect.succeed(configured({ level: 1 })),
        changes: () => Stream.make(configured({ level: 1 })),
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([steady], instance, [], undefined, settings);
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const started = yield* Ref.get(starts);
        const failures = yield* failuresOf("steady");
        assert.deepStrictEqual({ started, failures }, { started: 1, failures: [] });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("PluginSupervisor entries", () => {
  it.effect("gives each plugin's layer the settings and secrets of its own entry only", () =>
    Effect.gen(function* () {
      const Settings = Schema.Struct({ project: Schema.String });
      const seen = yield* Ref.make<ReadonlyArray<string>>([]);
      /** A plugin whose layer records its project and the value of its `token` secret. */
      const reading = (name: string) =>
        testPlugin(name, {
          settings: Settings,
          secrets: [{ id: SecretId.make("token"), description: "The token", required: true }],
          layer: Layer.effect(
            Sources,
            Effect.gen(function* () {
              const { project } = yield* PluginSettings<typeof Settings.Type>();
              const token = yield* (yield* PluginSecrets).get(SecretId.make("token"));
              const value = Option.match(token, { onNone: () => "unset", onSome: Redacted.value });
              yield* Ref.update(seen, (all) => [...all, `${name}: ${project}, ${value}`]);
              return {
                source: Option.some(
                  testSource([StreamName.make(`${name}.ping`)], () => Effect.never),
                ),
              };
            }),
          ),
        });
      const base = yield* instanceWith([]);
      const plugins = yield* Schema.decodeEffect(PluginEntries)({
        alpha: { project: "api", secrets: { token: "ALPHA_TOKEN" } },
        beta: { project: "web", secrets: { token: "BETA_TOKEN" } },
      });
      const instance = LoadedInstance.make({
        ...base,
        config: UsineConfig.make({ ...base.config, plugins }),
      });
      const { layer } = supervisedRuntime(
        [reading("alpha"), reading("beta")],
        instance,
        [],
        undefined,
        PluginSettingsSource.configured.pipe(Layer.provide(fixedInstanceLayer(instance))),
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const layers = yield* Ref.get(seen);
        assert.deepStrictEqual([...layers].sort(), [
          "alpha: api, alpha-secret",
          "beta: web, beta-secret",
        ]);
      }).pipe(
        Effect.provide(
          Layer.merge(
            layer,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ALPHA_TOKEN: "alpha-secret",
                BETA_TOKEN: "beta-secret",
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );
});
