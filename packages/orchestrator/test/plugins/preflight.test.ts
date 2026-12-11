import { assert, describe, it } from "@effect/vitest";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { PluginName, StreamName } from "@usine/core/plugin";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import { preflight } from "@usine/plugin/preflight";
import { Sources } from "@usine/plugin/source";
import {
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { type ConfiguredPlugin, PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { pluginPreflightFailed } from "../../src/plugins/core-messages.ts";
import { PluginPreflights } from "../../src/plugins/preflight/preflight.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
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
