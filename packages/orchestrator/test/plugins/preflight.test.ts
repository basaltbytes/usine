import { assert, describe, it } from "@effect/vitest";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { PluginName, SourceFailure, StreamName } from "@usine/core/plugin";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import { type PluginPreflight, preflight } from "@usine/plugin/preflight";
import { Sources } from "@usine/plugin/source";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { type ConfiguredPlugin, PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { pluginPreflightDegraded, pluginPreflightFailed } from "../../src/plugins/core-messages.ts";
import { PluginPreflights } from "../../src/plugins/preflight/preflight.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { instanceWith, supervisedRuntime, testPlugin, testSource } from "./support.ts";

const tokenMissing = {
  code: MessageCode.make("echo.token_refused"),
  data: Schema.Struct({ variable: Schema.String }),
  title: Option.some(MessageTemplate.make("Token refused")),
  template: MessageTemplate.make("The tool refuses the token: set {variable} to a valid token."),
};

const Settings = Schema.Struct({ greeting: Schema.String });
type Settings = typeof Settings.Type;

/**
 * The `echo` plugin, whose preflight fails while its token secret isn't set, and whose source
 * records the greeting of each start.
 */
const echoPlugin = (starts: Ref.Ref<ReadonlyArray<string>>) =>
  testPlugin("echo", {
    settings: Settings,
    messages: [tokenMissing],
    secrets: [{ id: SecretId.make("token"), description: "The tool's token", required: false }],
    layer: Layer.unwrap(
      Effect.gen(function* () {
        const { greeting } = yield* PluginSettings<Settings>();
        const token = yield* (yield* PluginSecrets).get(SecretId.make("token")).pipe(Effect.orDie);
        return Layer.merge(
          Layer.succeed(Sources, {
            source: Option.some(
              testSource([StreamName.make("echo.ping")], () =>
                Ref.update(starts, (seen) => [...seen, greeting]).pipe(
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
          }),
          preflight(
            Effect.succeed(
              Option.isSome(token)
                ? { _tag: "Passed" as const }
                : {
                    _tag: "Failed" as const,
                    findings: [{ code: tokenMissing.code, data: { variable: "ECHO_TOKEN" } }],
                  },
            ),
          ),
        );
      }),
    ),
  });

/** The `quiet` plugin, which counts the builds of its layer. */
const quietPlugin = (builds: Ref.Ref<number>) =>
  testPlugin("quiet", {
    layer: Layer.effect(
      Sources,
      Ref.update(builds, (count) => count + 1).pipe(
        Effect.as({ source: Option.some(testSource([StreamName.make("quiet.ping")])) }),
      ),
    ),
  });

/** The `probe` plugin, whose preflight returns what `outcome` holds at each run. */
const probePlugin = (outcome: Ref.Ref<unknown>) =>
  testPlugin("probe", {
    layer: Layer.merge(
      Layer.succeed(Sources, {
        source: Option.some(testSource([StreamName.make("probe.ping")])),
      }),
      // SAFETY: none; the assertion stands for plugin code, such as plain JavaScript, that returns
      // any value, which the server decodes.
      preflight(Ref.get(outcome) as Effect.Effect<PluginPreflight>),
    ),
  });

const probeFailed = {
  _tag: "Failed",
  findings: [{ code: MessageCode.make("probe.unreachable"), data: { host: "probe.test" } }],
} as const;

/**
 * The `flaky` plugin, whose preflight returns what `outcome` holds, whose layer fails to build
 * while `broken` holds `true`, and whose source fails once `crash` completes.
 */
const flakyPlugin = (
  outcome: Ref.Ref<PluginPreflight>,
  broken: Ref.Ref<boolean>,
  crash: Deferred.Deferred<void>,
) =>
  testPlugin("flaky", {
    layer: Layer.unwrap(
      Effect.gen(function* () {
        if (yield* Ref.get(broken)) return yield* Effect.die("the flaky layer doesn't build");
        return Layer.merge(
          Layer.succeed(Sources, {
            source: Option.some(
              testSource([StreamName.make("flaky.ping")], () =>
                Deferred.await(crash).pipe(Effect.andThen(Effect.die("the flaky source crashed"))),
              ),
            ),
          }),
          outcome.pipe(Ref.get, preflight),
        );
      }),
    ),
  });

const flakyFailed: PluginPreflight = {
  _tag: "Failed",
  findings: [
    { code: MessageCode.make("flaky.unreachable"), data: { host: "flaky.test", attempts: 1 } },
  ],
};

/** The names of the running plugins, sorted. */
const runningPlugins = TriggerSources.use(({ attached }) => attached).pipe(
  Effect.map((names) => [...names].sort()),
);

/** Gives each plugin its entry from `entries`, and every change of them. */
const entriesFrom = (
  entries: SubscriptionRef.SubscriptionRef<Readonly<Record<string, ConfiguredPlugin>>>,
) => {
  const entryOf = (name: string) => (all: Readonly<Record<string, ConfiguredPlugin>>) =>
    all[name] ?? { settings: {}, secrets: {} };
  return Layer.succeed(PluginSettingsSource, {
    settings: (plugin) => Effect.map(SubscriptionRef.get(entries), entryOf(plugin)),
    changes: (plugin) => Stream.map(SubscriptionRef.changes(entries), entryOf(plugin)),
  });
};

/** A configuration provider over `env`, read again at each lookup. */
const mutableEnv = (env: Record<string, string>) =>
  ConfigProvider.make((path) => Effect.suspend(() => ConfigProvider.fromEnvRecord(env).load(path)));

/** Lets the forked plugins run until each waits on something. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

const failuresOf = (plugin: string) =>
  SourceFailures.use(({ current }) => current).pipe(
    Effect.map((failures) =>
      failures
        .filter((failure) => failure.plugin === plugin)
        .map(({ failure }) => ({ key: failure.key, code: failure.code })),
    ),
  );

describe("A plugin's preflight", () => {
  it.effect(
    "leaves a plugin stopped with its finding as a need until a fixed secret lets the retry start it",
    () => {
      const env: Record<string, string> = {};
      return Effect.gen(function* () {
        const starts = yield* Ref.make<ReadonlyArray<string>>([]);
        const entries = yield* SubscriptionRef.make<Readonly<Record<string, ConfiguredPlugin>>>({
          echo: { settings: { greeting: "hello" }, secrets: { token: "ECHO_TOKEN" } },
        });
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime(
          [echoPlugin(starts)],
          instance,
          [],
          undefined,
          entriesFrom(entries),
        );
        yield* Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          yield* Effect.forkScoped(supervisor.run);
          yield* settle;
          const stopped = yield* Ref.get(starts);
          assert.deepStrictEqual(stopped, []);
          const needs = yield* failuresOf("echo");
          assert.deepStrictEqual(needs, [
            { key: "supervisor:preflight", code: pluginPreflightFailed.code },
          ]);
          const last = yield* (yield* PluginPreflights).last(PluginName.make("echo"));
          assert.deepStrictEqual(
            Option.map(last, ({ outcome, findings }) => [
              outcome,
              findings.map(({ message }) => message),
            ]),
            Option.some([
              "Failed",
              // The catalog renders the data as Markdown text.
              ["The tool refuses the token: set ECHO\\_TOKEN to a valid token."],
            ]),
          );

          // The operator sets the variable; the retry after the delay starts the plugin.
          env.ECHO_TOKEN = "s3cret";
          yield* TestClock.adjust("1 minute");
          yield* settle;
          const started = yield* Ref.get(starts);
          assert.deepStrictEqual(started, ["hello"]);
          const cleared = yield* failuresOf("echo");
          assert.deepStrictEqual(cleared, []);

          // The on-demand preflight of the running plugin returns its result.
          const onDemand = yield* supervisor.preflight(PluginName.make("echo"));
          assert.deepStrictEqual(
            Option.map(onDemand, ({ outcome }) => outcome),
            Option.some("Passed"),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provideService(ConfigProvider.ConfigProvider, mutableEnv(env)));
    },
  );

  it.effect("starts a plugin again when its entry changes after a failed preflight", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make<ReadonlyArray<string>>([]);
      const entries = yield* SubscriptionRef.make<Readonly<Record<string, ConfiguredPlugin>>>({
        echo: { settings: { greeting: "hello" }, secrets: { token: "MISSING_TOKEN" } },
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime(
        [echoPlugin(starts)],
        instance,
        [],
        undefined,
        entriesFrom(entries),
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        yield* SubscriptionRef.set(entries, {
          echo: { settings: { greeting: "hi" }, secrets: { token: "ECHO_TOKEN" } },
        });
        yield* settle;
        const started = yield* Ref.get(starts);
        assert.deepStrictEqual(started, ["hi"]);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.scoped,
      Effect.provideService(ConfigProvider.ConfigProvider, mutableEnv({ ECHO_TOKEN: "s3cret" })),
    ),
  );
});

describe("A preflight on demand", () => {
  it.effect("stops a running plugin whose preflight fails, and only it, until a retry passes", () =>
    Effect.gen(function* () {
      const outcome = yield* Ref.make<unknown>({ _tag: "Passed" });
      const builds = yield* Ref.make(0);
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([quietPlugin(builds), probePlugin(outcome)], instance);
      yield* Effect.gen(function* () {
        const supervisor = yield* PluginSupervisor;
        yield* Effect.forkScoped(supervisor.run);
        yield* settle;
        const runningBefore = yield* runningPlugins;

        yield* Ref.set(outcome, probeFailed);
        const failed = yield* supervisor.preflight(PluginName.make("probe"));
        yield* settle;
        const runningAfter = yield* runningPlugins;
        const needs = yield* failuresOf("probe");
        assert.deepStrictEqual<unknown>(
          {
            outcome: Option.map(failed, ({ outcome }) => outcome),
            runningBefore,
            runningAfter,
            needs,
          },
          {
            outcome: Option.some("Failed"),
            runningBefore: ["probe", "quiet"],
            runningAfter: ["quiet"],
            needs: [{ key: "supervisor:preflight", code: pluginPreflightFailed.code }],
          },
        );

        // The retry after the delay runs the preflight again, which passes now.
        yield* Ref.set(outcome, { _tag: "Passed" });
        yield* TestClock.adjust("1 second");
        yield* settle;
        const restarted = yield* runningPlugins;
        const cleared = yield* failuresOf("probe");
        const built = yield* Ref.get(builds);
        assert.deepStrictEqual(
          { restarted, cleared, built },
          { restarted: ["probe", "quiet"], cleared: [], built: 1 },
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("returns the result of the preflight that it starts for a stopped plugin", () =>
    Effect.gen(function* () {
      const outcome = yield* Ref.make<unknown>(probeFailed);
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([probePlugin(outcome)], instance);
      yield* Effect.gen(function* () {
        const supervisor = yield* PluginSupervisor;
        yield* Effect.forkScoped(supervisor.run);
        yield* settle;
        const runningBefore = yield* runningPlugins;

        yield* Ref.set(outcome, { _tag: "Passed" });
        const result = yield* supervisor.preflight(PluginName.make("probe"));
        yield* settle;
        const runningAfter = yield* runningPlugins;
        const last = yield* (yield* PluginPreflights).last(PluginName.make("probe"));
        assert.deepStrictEqual<unknown>(
          {
            returned: Option.map(result, ({ outcome }) => outcome),
            last: Option.map(last, ({ outcome }) => outcome),
            runningBefore,
            runningAfter,
          },
          {
            returned: Option.some("Passed"),
            last: Option.some("Passed"),
            runningBefore: [],
            runningAfter: ["probe"],
          },
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a running plugin whose preflight is degraded running, with its findings", () =>
    Effect.gen(function* () {
      const outcome = yield* Ref.make<unknown>({ _tag: "Passed" });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([probePlugin(outcome)], instance);
      yield* Effect.gen(function* () {
        const supervisor = yield* PluginSupervisor;
        yield* Effect.forkScoped(supervisor.run);
        yield* settle;

        yield* Ref.set(outcome, { _tag: "Degraded", findings: probeFailed.findings });
        const degraded = yield* supervisor.preflight(PluginName.make("probe"));
        yield* settle;
        const running = yield* runningPlugins;
        const needs = yield* failuresOf("probe");
        assert.deepStrictEqual<unknown>(
          { outcome: Option.map(degraded, ({ outcome }) => outcome), running, needs },
          {
            outcome: Option.some("Degraded"),
            running: ["probe"],
            needs: [{ key: "supervisor:preflight", code: pluginPreflightDegraded.code }],
          },
        );
        const plugin = PluginName.make("probe");
        const repair = {
          _tag: "Open" as const,
          label: "Settings",
          url: new URL("https://probe.test/"),
        };
        const finding = {
          ...probeFailed.findings[0],
          data: { host: "probe.test", attempts: 1 },
          source: { key: "token", repairs: [repair] },
        };
        yield* Ref.set(outcome, { _tag: "Degraded", findings: [finding, ...probeFailed.findings] });
        yield* supervisor.preflight(plugin);
        const failures = yield* SourceFailures;
        const mixed = yield* failures.current;
        assert.deepStrictEqual(
          mixed.map(({ failure }) => failure.key),
          ["token", "supervisor:preflight"],
        );
        const token = mixed[0]?.failure;
        assert(token !== undefined);
        assert.deepStrictEqual(token.repairs, [repair]);
        yield* failures.replace(plugin, [SourceFailure.make({ ...token, repairs: [] })]);
        yield* Ref.set(outcome, { _tag: "Degraded", findings: [finding] });
        yield* supervisor.preflight(plugin);
        const refreshed = yield* failures.current;
        assert.deepStrictEqual(refreshed, [{ plugin, failure: token }]);
        yield* failures.replace(plugin, []);
        const cleared = yield* failuresOf("probe");
        assert.deepStrictEqual(cleared, []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "answers with the last result after 60 seconds when the start that it wakes runs no preflight",
    () =>
      Effect.gen(function* () {
        const outcome = yield* Ref.make<PluginPreflight>(flakyFailed);
        const broken = yield* Ref.make(false);
        const crash = yield* Deferred.make<void>();
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([flakyPlugin(outcome, broken, crash)], instance);
        yield* Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          yield* Effect.forkScoped(supervisor.run);
          yield* settle;
          const before = yield* (yield* PluginPreflights).last(PluginName.make("flaky"));

          // The layer no longer builds, so each start after the wakeup fails before its preflight.
          yield* Ref.set(broken, true);
          const call = yield* Effect.forkScoped(supervisor.preflight(PluginName.make("flaky")));
          yield* settle;
          yield* TestClock.adjust("59 seconds");
          yield* settle;
          const early = call.pollUnsafe();
          yield* TestClock.adjust("1 second");
          const answered = yield* Fiber.join(call);
          assert.deepStrictEqual<unknown>(
            { early: early === undefined, outcome: Option.map(before, ({ outcome }) => outcome) },
            { early: true, outcome: Option.some("Failed") },
          );
          assert.deepStrictEqual(answered, before);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "answers at once for a plugin that stopped for another reason after its wait ended",
    () =>
      Effect.gen(function* () {
        const outcome = yield* Ref.make<PluginPreflight>(flakyFailed);
        const broken = yield* Ref.make(false);
        const crash = yield* Deferred.make<void>();
        const instance = yield* instanceWith([]);
        const { layer } = supervisedRuntime([flakyPlugin(outcome, broken, crash)], instance);
        yield* Effect.gen(function* () {
          const supervisor = yield* PluginSupervisor;
          yield* Effect.forkScoped(supervisor.run);
          yield* settle;

          // The wait after the failed preflight ends with its delay, and the plugin starts.
          yield* Ref.set(outcome, { _tag: "Passed" });
          yield* TestClock.adjust("1 second");
          yield* settle;
          const started = yield* runningPlugins;

          // The source fails, so the plugin waits for its restart, with no preflight wait.
          yield* Deferred.succeed(crash, undefined);
          yield* settle;
          const stopped = yield* runningPlugins;
          const call = yield* Effect.forkScoped(supervisor.preflight(PluginName.make("flaky")));
          yield* settle;
          const answered = call.pollUnsafe();
          assert.deepStrictEqual<unknown>(
            { started, stopped, answered: answered !== undefined },
            { started: ["flaky"], stopped: [], answered: true },
          );
          const result = yield* Fiber.join(call);
          assert.deepStrictEqual(
            Option.map(result, ({ outcome }) => outcome),
            Option.some("Passed"),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});

describe("A preflight's result", () => {
  it.effect("that isn't a preflight outcome fails that plugin's preflight only", () =>
    Effect.gen(function* () {
      const outcome = yield* Ref.make<unknown>({ _tag: "Failed" });
      const builds = yield* Ref.make(0);
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime([probePlugin(outcome), quietPlugin(builds)], instance);
      yield* Effect.gen(function* () {
        const supervisor = yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        const running = yield* runningPlugins;
        const last = yield* (yield* PluginPreflights).last(PluginName.make("probe"));
        const needs = yield* failuresOf("probe");
        assert.deepStrictEqual<unknown>(
          {
            supervising: supervisor.pollUnsafe() === undefined,
            running,
            last: Option.map(last, ({ outcome, findings }) => [
              outcome,
              findings.map(({ code }) => code),
            ]),
            needs,
          },
          {
            supervising: true,
            running: ["quiet"],
            last: Option.some(["Failed", ["usine.preflight_invalid"]]),
            needs: [{ key: "supervisor:preflight", code: pluginPreflightFailed.code }],
          },
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("is Failed when the preflight doesn't answer within 60 seconds", () =>
    Effect.gen(function* () {
      const preflights = yield* PluginPreflights;
      const plugin = testPlugin("probe");
      const run = yield* Effect.forkChild(preflights.run(plugin, Effect.never));
      yield* TestClock.adjust("59 seconds");
      const early = run.pollUnsafe();
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(run);
      assert.deepStrictEqual(
        {
          early: early === undefined,
          outcome: result.outcome,
          findings: result.findings.map(({ code }) => code),
        },
        { early: true, outcome: "Failed", findings: ["usine.preflight_timeout"] },
      );
    }).pipe(Effect.provide(PluginPreflights.layer)),
  );
});

describe("A change of one plugin's entry", () => {
  it.effect("rebuilds only that plugin's layer", () =>
    Effect.gen(function* () {
      const starts = yield* Ref.make<ReadonlyArray<string>>([]);
      const builds = yield* Ref.make(0);
      const entries = yield* SubscriptionRef.make<Readonly<Record<string, ConfiguredPlugin>>>({
        echo: { settings: { greeting: "hello" }, secrets: { token: "ECHO_TOKEN" } },
      });
      const instance = yield* instanceWith([]);
      const { layer } = supervisedRuntime(
        [echoPlugin(starts), quietPlugin(builds)],
        instance,
        [],
        undefined,
        entriesFrom(entries),
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* settle;
        yield* SubscriptionRef.update(entries, (all) => ({
          ...all,
          echo: { settings: { greeting: "bonjour" }, secrets: { token: "ECHO_TOKEN" } },
        }));
        yield* settle;
        const started = yield* Ref.get(starts);
        const built = yield* Ref.get(builds);
        assert.deepStrictEqual({ started, built }, { started: ["hello", "bonjour"], built: 1 });
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.scoped,
      Effect.provideService(ConfigProvider.ConfigProvider, mutableEnv({ ECHO_TOKEN: "s3cret" })),
    ),
  );
});
