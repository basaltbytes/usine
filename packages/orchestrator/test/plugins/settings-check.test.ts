import { assert, describe, it } from "@effect/vitest";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, StreamName } from "@usine/core/plugin";
import { PluginError } from "@usine/plugin";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import type { SettingsCheck } from "@usine/plugin/settings-check";
import { Sources } from "@usine/plugin/source";
import {
  Context,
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
import { TestClock } from "effect/testing";
import { PluginSettingsSource } from "../../src/plugins/host/host.ts";
import { hostService } from "../../src/plugins/host/services.ts";
import {
  PluginSettingsChecks,
  type SettingsCheckResult,
} from "../../src/plugins/settings-check/settings-check.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor } from "../../src/plugins/supervisor.ts";
import { instanceWith, supervisedRuntime, testPlugin, testSource } from "./support.ts";

/** An entry of `settings`, without secrets. */
const configured = (settings: Schema.JsonObject) => ({ settings, secrets: {} });

const Settings = Schema.Struct({ project: Schema.String });
type Settings = typeof Settings.Type;

const unknownProject = {
  code: MessageCode.make("tuned.unknown_project"),
  data: Schema.Struct({ project: Schema.String }),
  title: Option.some(MessageTemplate.make("Project {project} not found")),
  template: MessageTemplate.make("The project {project} doesn't exist in the tool."),
};

/** A check that refuses the project `missing`. */
const refusesMissing: SettingsCheck<Settings> = Effect.map(
  PluginSettings<Settings>(),
  ({ project }) =>
    project === "missing"
      ? [{ path: ["project"], code: unknownProject.code, data: { project } }]
      : [],
);

/** The `tuned` plugin, whose source completes `started` with the settings its layer read. */
const tunedPlugin = (
  started: Deferred.Deferred<string>,
  overrides: Parameters<typeof testPlugin>[1] = {},
) =>
  testPlugin("tuned", {
    settings: Settings,
    messages: [unknownProject],
    secrets: [{ id: SecretId.make("token"), description: "The tool's token", required: false }],
    checkSettings: Option.some(refusesMissing),
    layer: Layer.effect(
      Sources,
      Effect.gen(function* () {
        const { project } = yield* PluginSettings<Settings>();
        return {
          source: Option.some(
            testSource([StreamName.make("tuned.ping")], () =>
              Deferred.succeed(started, project).pipe(Effect.andThen(Effect.never)),
            ),
          ),
        };
      }),
    ),
    ...overrides,
  });

/** Gives the `tuned` plugin the settings that `current` holds, and every change of them. */
const settingsFrom = (current: SubscriptionRef.SubscriptionRef<Schema.JsonObject>) =>
  Layer.succeed(PluginSettingsSource, {
    settings: () => Effect.map(SubscriptionRef.get(current), configured),
    changes: () => Stream.map(SubscriptionRef.changes(current), configured),
  });

/** Lets the forked plugins run until each waits on something. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
});

const failuresOf = SourceFailures.use(({ current }) => current).pipe(
  Effect.map((failures) =>
    failures.map(({ failure }) => ({
      key: failure.key,
      code: failure.code,
      message: failure.message,
    })),
  ),
);

/** Runs `body` with the supervisor running `plugins` on the settings that `current` holds. */
const supervised = <A, E, R>(
  plugins: Parameters<typeof supervisedRuntime>[0],
  current: SubscriptionRef.SubscriptionRef<Schema.JsonObject>,
  body: Effect.Effect<A, E, R>,
  services: Parameters<typeof supervisedRuntime>[2] = [],
) =>
  Effect.gen(function* () {
    const instance = yield* instanceWith([]);
    const { layer } = supervisedRuntime(
      plugins,
      instance,
      services,
      undefined,
      settingsFrom(current),
    );
    return yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      yield* settle;
      return yield* body;
    }).pipe(Effect.provide(layer));
  });

describe("The supervisor's settings check", () => {
  it.effect("doesn't start a plugin whose check finds a problem, until the setting changes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<string>();
      const runs = yield* Ref.make(0);
      const current = yield* SubscriptionRef.make<Schema.JsonObject>({ project: "missing" });
      const counted = tunedPlugin(started, {
        checkSettings: Option.some(
          Ref.update(runs, (count) => count + 1).pipe(Effect.andThen(refusesMissing)),
        ),
      });
      yield* supervised(
        [counted],
        current,
        Effect.gen(function* () {
          const shown = yield* failuresOf;
          assert.deepStrictEqual(shown, [
            {
              key: "settings:project",
              code: "tuned.unknown_project",
              message: "The project missing doesn't exist in the tool.",
            },
          ]);
          const early = yield* Deferred.isDone(started);
          assert.isFalse(early);
          // The same settings again don't run the check again.
          yield* SubscriptionRef.set(current, { project: "missing" });
          yield* settle;
          const once = yield* Ref.get(runs);
          assert.strictEqual(once, 1);

          yield* SubscriptionRef.set(current, { project: "demo" });
          const project = yield* Deferred.await(started);
          assert.strictEqual(project, "demo");
          const twice = yield* Ref.get(runs);
          assert.strictEqual(twice, 2);
          const cleared = yield* failuresOf;
          assert.deepStrictEqual(cleared, []);
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("checks the settings of a plugin whose layer doesn't build", () =>
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const started = yield* Deferred.make<string>();
      const current = yield* SubscriptionRef.make<Schema.JsonObject>({ project: "demo" });
      const broken = tunedPlugin(started, {
        checkSettings: Option.some(Deferred.succeed(checked, undefined).pipe(Effect.as([]))),
        layer: Layer.effect(
          Sources,
          Effect.fail(PluginError.make({ message: "The tool is down" })),
        ),
      });
      yield* supervised(
        [broken],
        current,
        Effect.gen(function* () {
          const ran = yield* Deferred.isDone(checked);
          assert.isTrue(ran);
          const shown = yield* failuresOf;
          assert.deepStrictEqual(
            shown.map(({ key }) => key),
            ["supervisor:stopped"],
          );
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("cuts a check at 10 seconds, reports it, and starts the plugin anyway", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<string>();
      const current = yield* SubscriptionRef.make<Schema.JsonObject>({ project: "demo" });
      const stuck = tunedPlugin(started, { checkSettings: Option.some(Effect.never) });
      yield* supervised(
        [stuck],
        current,
        Effect.gen(function* () {
          const early = yield* Deferred.isDone(started);
          assert.isFalse(early);
          yield* TestClock.adjust("10 seconds");
          const project = yield* Deferred.await(started);
          assert.strictEqual(project, "demo");
          const shown = yield* failuresOf;
          assert.deepStrictEqual(shown, [
            {
              key: "supervisor:settings_check",
              code: "plugin.settings_check_failed",
              message:
                "The settings check of the tuned plugin has no result (timeout): it didn't answer within 10s.",
            },
          ]);
        }),
      );
    }).pipe(Effect.scoped),
  );
});

/** The facts of the `pager` host service: whether the instance pages anyone. */
class PagerFacts extends Context.Service<PagerFacts, { readonly paging: boolean }>()(
  "@usine/orchestrator/test/plugins/settings-check.test/PagerFacts",
) {}

class Pager extends Context.Service<Pager, { readonly page: string }>()(
  "@usine/orchestrator/test/plugins/settings-check.test/Pager",
) {}

const pager = hostService(
  "pager",
  Pager,
  { page: "on-call" },
  {
    tag: PagerFacts,
    compute: (config) => Effect.succeed({ paging: config.repos.length > 0 }),
  },
);

const readsPagerFacts: SettingsCheck<Settings, PagerFacts> = Effect.gen(function* () {
  const { paging } = yield* PagerFacts;
  return paging
    ? []
    : [{ path: ["project"], code: unknownProject.code, data: { project: "none" } }];
});

describe("PluginSettingsChecks.run", () => {
  it.effect(
    "is unchecked for a timeout, a defect, a code outside the catalog, and unlisted facts",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string>();
        const current = yield* SubscriptionRef.make<Schema.JsonObject>({ project: "demo" });
        const instance = yield* instanceWith([]);
        const candidate = {
          settings: { project: "demo" },
          secrets: new Map(),
          config: instance.config,
        };
        const withCheck = (
          check: SettingsCheck<Settings, PagerFacts>,
          uses: ReadonlyArray<string> = [],
        ) =>
          tunedPlugin(started, {
            checkSettings: Option.some(check),
            uses: uses.map((name) => HostServiceName.make(name)),
          });
        const reasonOf = (result: SettingsCheckResult) =>
          result._tag === "Unchecked" ? result.reason : `checked ${result.problems.length}`;
        yield* supervised(
          [],
          current,
          Effect.gen(function* () {
            const checks = yield* PluginSettingsChecks;
            const pending = yield* Effect.forkChild(checks.run(withCheck(Effect.never), candidate));
            yield* TestClock.adjust("10 seconds");
            const timedOut = yield* Fiber.join(pending);
            const results = yield* Effect.forEach(
              [
                withCheck(Effect.die("the tool's client crashed")),
                withCheck(
                  Effect.succeed([{ path: [], code: MessageCode.make("tuned.other"), data: {} }]),
                ),
                withCheck(readsPagerFacts),
                withCheck(readsPagerFacts, ["pager"]),
              ],
              // The ambient facts say that nobody is paged: a check reads only the candidate's.
              (plugin) =>
                checks
                  .run(plugin, candidate)
                  .pipe(Effect.provideService(PagerFacts, { paging: false })),
            );
            assert.deepStrictEqual([timedOut, ...results].map(reasonOf), [
              "timeout",
              "failed",
              "invalid",
              "invalid",
              "checked 0",
            ]);
          }),
          [pager],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("reads the candidate's settings and secrets, not the running ones", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<string>();
      const seen = yield* Ref.make(Option.none<readonly [string, Option.Option<string>]>());
      const current = yield* SubscriptionRef.make<Schema.JsonObject>({ project: "demo" });
      const recording = tunedPlugin(started, {
        checkSettings: Option.some(
          Effect.gen(function* () {
            const { project } = yield* PluginSettings<Settings>();
            const token = yield* (yield* PluginSecrets)
              .get(SecretId.make("token"))
              .pipe(Effect.orDie);
            yield* Ref.set(
              seen,
              Option.some([project, Option.map(token, Redacted.value)] as const),
            );
            return [];
          }),
        ),
      });
      const instance = yield* instanceWith([]);
      yield* supervised(
        [recording],
        current,
        Effect.gen(function* () {
          const running = yield* Deferred.await(started);
          assert.strictEqual(running, "demo");
          const checks = yield* PluginSettingsChecks;
          const result = yield* checks.run(recording, {
            settings: { project: "next" },
            secrets: new Map([["token", Redacted.make("s3cret")]]),
            config: instance.config,
          });
          assert.strictEqual(result._tag, "Checked");
          const read = yield* Ref.get(seen);
          assert.deepStrictEqual(read, Option.some(["next", Option.some("s3cret")] as const));
        }),
      );
    }).pipe(Effect.scoped),
  );
});
