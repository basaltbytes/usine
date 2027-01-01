import { assert, describe, it } from "@effect/vitest";
import {
  ConfigurationChange,
  ConfigurationInvalid,
  configurationDiff,
  configurationEntities,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "@usine/config/configuration";
import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { InstancePath } from "@usine/core/configuration";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName } from "@usine/core/plugin";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { PluginSecrets, PluginSettings, SecretId } from "@usine/plugin/host";
import type { SettingsCheck } from "@usine/plugin/settings-check";
import sentry from "@usine/plugin-sentry";
import { gitHubPlugin } from "@usine/plugin-github";
import {
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { settingsCheckFailed } from "../../src/plugins/core-messages.ts";
import { gitHubHostFacts } from "../../src/github-client/github-client.ts";
import { HostServices } from "../../src/plugins/host/services.ts";
import type { AnyPlugin } from "../../src/plugins/registry.ts";
import { pluginCheckedStore } from "../../src/plugins/settings-check/save.ts";
import { PluginSettingsChecks } from "../../src/plugins/settings-check/settings-check.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { bundledRegistry } from "../support/registry.ts";
import { instanceWith, testPlugin } from "./support.ts";

const Settings = Schema.Struct({ project: Schema.String });
type Settings = typeof Settings.Type;

const unknownProject = {
  code: MessageCode.make("tuned.unknown_project"),
  data: Schema.Struct({ project: Schema.String }),
  title: Option.some(MessageTemplate.make("Project {project} not found")),
  template: MessageTemplate.make("The project {project} doesn't exist in the tool."),
};

/** The `tuned` plugin, whose check refuses the project `missing` and counts its runs. */
const tunedPlugin = (runs: Ref.Ref<number>) =>
  testPlugin("tuned", {
    settings: Settings,
    messages: [unknownProject],
    checkSettings: Option.some(
      Ref.update(runs, (count) => count + 1).pipe(
        Effect.andThen(PluginSettings<Settings>()),
        Effect.map(({ project }) =>
          project === "missing"
            ? [{ path: ["project"], code: unknownProject.code, data: { project } }]
            : [],
        ),
      ) satisfies SettingsCheck<Settings>,
    ),
  });

/**
 * A plugin whose check reads its `token` secret and adds its name and the token's value to `seen`.
 */
const tokenPlugin = (name: string, seen: Ref.Ref<ReadonlyArray<string>>) =>
  testPlugin(name, {
    settings: Settings,
    secrets: [{ id: SecretId.make("token"), description: "The token", required: false }],
    checkSettings: Option.some(
      Effect.gen(function* () {
        const token = yield* (yield* PluginSecrets).get(SecretId.make("token"));
        const value = Option.match(token, { onNone: () => "unset", onSome: Redacted.value });
        yield* Ref.update(seen, (all) => [...all, `${name}: ${value}`]);
        return [];
      }).pipe(Effect.orDie) satisfies SettingsCheck<Settings>,
    ),
  });

/** The plugin `name`, which reads the GitHub facts and whose check refuses an unset `project`. */
const requiringPlugin = (name: string) => {
  const unset = {
    code: MessageCode.make(`${name}.project_unset`),
    data: Schema.Struct({}),
    title: Option.some(MessageTemplate.make("Project not set")),
    template: MessageTemplate.make("Set a project."),
  };
  return testPlugin(name, {
    settings: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
    messages: [unset],
    uses: [HostServiceName.make("github")],
    checkSettings: Option.some(
      Effect.map(PluginSettings<{ readonly project?: string }>(), ({ project }) =>
        project === undefined ? [{ path: ["project"], code: unset.code, data: {} }] : [],
      ),
    ),
  });
};

/** The `hanging` plugin, which reads the GitHub facts and whose check never returns. */
const hangingPlugin = testPlugin("hanging", {
  settings: Settings,
  uses: [HostServiceName.make("github")],
  checkSettings: Option.some(Effect.never),
});

const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, description: "No network in tests" }),
    }),
  ),
);

/**
 * Builds the configuration store of the bundled `plugins` and those `installed` in the instance, and returns it unwrapped, as the store that seeds
 * a stored configuration, and wrapped by the plugins' settings checks, over the GitHub facts.
 */
const stores = (
  plugins: ReadonlyArray<AnyPlugin>,
  services: Layer.Layer<HostServices>,
  http = unreachable,
  installed: ReadonlyArray<AnyPlugin> = [],
) =>
  Effect.gen(function* () {
    const registry = bundledRegistry(plugins, installed).pipe(Layer.provideMerge(services));
    const parser = ConfigParser.layer.pipe(
      Layer.provide(MarcbachmannCelLayer),
      Layer.provideMerge(registry),
    );
    const checks = PluginSettingsChecks.layer.pipe(
      Layer.provide(SourceFailures.layer),
      Layer.provide(registry),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    );
    const base = yield* Layer.build(
      Layer.mergeAll(memoryConfigurationLayer.pipe(Layer.provideMerge(parser)), checks),
    );
    const wrapped = yield* Layer.build(
      pluginCheckedStore.pipe(Layer.provide(Layer.succeedContext(base))),
    );
    return {
      seed: Context.get(base, ConfigurationStore),
      store: Context.get(wrapped, ConfigurationStore),
    };
  });

/** The environment of the GitHub tests, where the conventional webhook secret variable is set. */
const environment = ConfigProvider.layer(
  ConfigProvider.fromEnv({ env: { USINE_GITHUB_WEBHOOK_SECRET: "webhook-secret" } }),
);

const zero = ConfigurationRevisionNumber.make(0);
const metadata = { actor: Option.none(), message: Option.none() };

const pluginKey = (name: string) =>
  ConfigurationEntityKey.make({ kind: "plugin", identifier: ConfigurationEntityId.make(name) });

/** Commits the test instance with the plugin entries `entries` to `store`. */
const seed = (store: ConfigurationStore["Service"], entries: Record<string, Schema.JsonObject>) =>
  Effect.gen(function* () {
    const instance = yield* instanceWith([]);
    const changes = [
      ...configurationDiff([], configurationEntities(instance)),
      ...Object.entries(entries).map(([name, value]) =>
        ConfigurationChange.make({
          key: pluginKey(name),
          before: Option.none(),
          after: Option.some(value),
        }),
      ),
    ];
    return yield* store.commit({ expected: zero, changes, ...metadata });
  });

/** The change of the entry of `name` from `before` to `after`, where `None` is no entry. */
const entryChange = (
  name: string,
  before: Option.Option<Schema.JsonObject>,
  after: Option.Option<Schema.JsonObject>,
) => ConfigurationChange.make({ key: pluginKey(name), before, after });

/** The change of the settings stored in `store` that sets `github.identity` to `identity`. */
const identityChange = (store: ConfigurationStore["Service"], identity: "app" | "personal") =>
  Effect.gen(function* () {
    const configuration = yield* store.read;
    assert(Option.isSome(configuration.instance));
    const stored = configurationEntities(configuration.instance.value).find(
      ({ key }) => key.kind === "settings",
    );
    assert(stored !== undefined);
    const value = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(stored.value);
    return ConfigurationChange.make({
      key: stored.key,
      before: Option.some(stored.value),
      after: Option.some({ ...value, github: { identity } }),
    });
  });

/**
 * Commits `changes` on the stored revision, past the ten seconds that a check without an answer
 * takes, and returns the commit's result.
 */
const commitPastTimeout = (
  store: ConfigurationStore["Service"],
  changes: ReadonlyArray<ConfigurationChange>,
) =>
  Effect.gen(function* () {
    const { number } = yield* store.read;
    const fiber = yield* store
      .commit({ expected: number, changes, ...metadata })
      .pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    return yield* Fiber.join(fiber);
  });

/** Returns the problems of a refused commit as their entity, path, code, and message. */
const refusal = (result: Result.Result<unknown, unknown>) => {
  assert(Result.isFailure(result) && Schema.is(ConfigurationInvalid)(result.failure));
  return result.failure.problems.flatMap(({ file, details }) =>
    (details ?? []).map(({ path, code, message }) => ({ entity: file, path, code, message })),
  );
};

describe("The plugins' settings checks at a save", () => {
  it.effect("refuses the second Sentry project on the stored plugin entry", () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request, url) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json([], {
              status: url.searchParams.get("project") === "missing" ? 404 : 200,
            }),
          ),
        ),
      );
      const { seed: base, store } = yield* stores([sentry], HostServices.layer([]), http);
      yield* seed(base, {});
      const before = yield* store.read;
      const result = yield* commitPastTimeout(store, [
        entryChange(
          "sentry",
          Option.none(),
          Option.some({
            organization: "acme",
            projects: ["api", "missing"],
            secrets: { token: "SENTRY_AUTH_TOKEN" },
          }),
        ),
      ]);
      assert.deepStrictEqual(
        refusal(result).map(({ entity, path, code }) => [entity, path, code]),
        [
          [
            InstancePath.make("plugin:sentry"),
            ["projects", 1],
            MessageCode.make("sentry.project_unreadable"),
          ],
        ],
      );
      assert.strictEqual((yield* store.read).number, before.number);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ SENTRY_AUTH_TOKEN: "test-token" })),
      ),
    ),
  );

  it.effect("refuse a save at plugin:<name> and the problem's path, with its sentence", () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const { seed: base, store } = yield* stores([tunedPlugin(runs)], HostServices.layer([]));
      yield* seed(base, {});
      const before = yield* store.read;
      const result = yield* commitPastTimeout(store, [
        entryChange("tuned", Option.none(), Option.some({ project: "missing" })),
      ]);
      assert.deepStrictEqual(refusal(result), [
        {
          entity: InstancePath.make("plugin:tuned"),
          path: ["project"],
          code: unknownProject.code,
          message: "The project missing doesn't exist in the tool.",
        },
      ]);
      const after = yield* store.read;
      assert.strictEqual(after.number, before.number);
    }).pipe(Effect.scoped),
  );

  // A bundled plugin runs on its defaults. Another one without an entry is one whose entry was
  // removed: its check refused the removal that is also the first import, and later changes of the
  // facts that it reads.
  it.effect("check a plugin without an entry only when it is bundled", () =>
    Effect.gen(function* () {
      const { store } = yield* stores([requiringPlugin("shipped")], gitHubHostFacts, unreachable, [
        requiringPlugin("added"),
      ]);
      const unset = yield* seed(store, {}).pipe(Effect.result);
      assert.deepStrictEqual(
        refusal(unset).map(({ entity, path }) => [entity, path]),
        [[InstancePath.make("plugin:shipped"), ["project"]]],
      );
      yield* seed(store, { shipped: { project: "api" } });
      const personal = yield* identityChange(store, "personal");
      const identity = yield* commitPastTimeout(store, [personal]);
      assert.isTrue(Result.isSuccess(identity));
    }).pipe(Effect.scoped),
  );

  it.effect("give each plugin's check the secrets that its own entry maps", () =>
    Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([]);
      const { seed: base, store } = yield* stores(
        [tokenPlugin("alpha", seen), tokenPlugin("beta", seen)],
        HostServices.layer([]),
      );
      yield* seed(base, {});
      const result = yield* commitPastTimeout(store, [
        entryChange(
          "alpha",
          Option.none(),
          Option.some({ project: "api", secrets: { token: "ALPHA_TOKEN" } }),
        ),
        entryChange(
          "beta",
          Option.none(),
          Option.some({ project: "web", secrets: { token: "BETA_TOKEN" } }),
        ),
      ]);
      assert.isTrue(Result.isSuccess(result));
      const checks = yield* Ref.get(seen);
      assert.deepStrictEqual([...checks].sort(), ["alpha: alpha-secret", "beta: beta-secret"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ALPHA_TOKEN: "alpha-secret", BETA_TOKEN: "beta-secret" }),
        ),
      ),
    ),
  );

  it.effect("don't run a plugin's check when a save changes neither its entry nor its facts", () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const { seed: base, store } = yield* stores([tunedPlugin(runs)], gitHubHostFacts);
      const seeded = yield* seed(base, { tuned: { project: "api" } });
      assert.isTrue(seeded.number > 0);
      const result = yield* commitPastTimeout(store, [
        entryChange("other", Option.none(), Option.some({ package: "usine-plugin-other" })),
      ]);
      assert.isTrue(Result.isSuccess(result));
      const ran = yield* Ref.get(runs);
      assert.strictEqual(ran, 0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuse only a save that adds or changes the entry of a plugin whose check doesn't answer",
    () =>
      Effect.gen(function* () {
        const runs = yield* Ref.make(0);
        const { seed: base, store } = yield* stores(
          [hangingPlugin, tunedPlugin(runs)],
          gitHubHostFacts,
        );
        yield* seed(base, { hanging: { project: "api" } });
        const stored = yield* store.read;

        // A save that changes the plugin's entry waits ten seconds, then is refused.
        const changed = yield* commitPastTimeout(store, [
          entryChange("hanging", Option.some({ project: "api" }), Option.some({ project: "web" })),
        ]);
        assert.deepStrictEqual(refusal(changed), [
          {
            entity: InstancePath.make("plugin:hanging"),
            path: [],
            code: settingsCheckFailed.code,
            message:
              "The plugin hanging couldn't check these settings: it didn't answer within 10s",
          },
        ]);
        const unchanged = yield* store.read;
        assert.strictEqual(unchanged.number, stored.number);

        // A save of another plugin's entry is accepted.
        const other = yield* commitPastTimeout(store, [
          entryChange("tuned", Option.none(), Option.some({ project: "api" })),
        ]);
        assert.isTrue(Result.isSuccess(other));

        // A save that changes a fact that the plugin reads runs its check, and is accepted.
        const facts = yield* identityChange(store, "personal");
        const identity = yield* commitPastTimeout(store, [facts]);
        assert.isTrue(Result.isSuccess(identity));

        // The plugin's entry can always be removed.
        const removed = yield* commitPastTimeout(store, [
          entryChange("hanging", Option.some({ project: "api" }), Option.none()),
        ]);
        assert.isTrue(Result.isSuccess(removed));
        const final = yield* store.read;
        assert(Option.isSome(final.instance));
        assert.deepStrictEqual(Object.keys(final.instance.value.config.plugins), ["tuned"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuse GitHub webhooks with a personal identity, whichever of the two settings changes",
    () =>
      Effect.gen(function* () {
        const { seed: base, store } = yield* stores([gitHubPlugin], gitHubHostFacts);
        yield* seed(base, {});
        const refused = {
          entity: InstancePath.make("plugin:github"),
          path: ["webhooks", "mode"],
          code: MessageCode.make("github.webhooks_need_app"),
          message:
            "github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.",
        };
        const endpoint = {
          secrets: { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" },
          webhooks: { mode: "endpoint", public_url: "https://usine.example.com" },
        };

        // With the App identity, the endpoint is saved.
        const saved = yield* commitPastTimeout(store, [
          entryChange("github", Option.none(), Option.some(endpoint)),
        ]);
        assert.isTrue(Result.isSuccess(saved));
        // A change of the identity alone is refused at the plugin's setting.
        const personal = yield* identityChange(store, "personal");
        const identity = yield* commitPastTimeout(store, [personal]);
        assert.deepStrictEqual(refusal(identity), [refused]);

        // With a personal identity, setting the endpoint is refused.
        const off = yield* commitPastTimeout(store, [
          entryChange("github", Option.some(endpoint), Option.none()),
        ]);
        assert.isTrue(Result.isSuccess(off));
        const personalAgain = yield* identityChange(store, "personal");
        const nowPersonal = yield* commitPastTimeout(store, [personalAgain]);
        assert.isTrue(Result.isSuccess(nowPersonal));
        const entry = yield* commitPastTimeout(store, [
          entryChange("github", Option.none(), Option.some(endpoint)),
        ]);
        assert.deepStrictEqual(refusal(entry), [refused]);
      }).pipe(Effect.scoped, Effect.provide(environment)),
  );

  it.effect(
    "refuse the GitHub endpoint unless its webhook secret maps to a variable that is set",
    () =>
      Effect.gen(function* () {
        const { seed: base, store } = yield* stores([gitHubPlugin], gitHubHostFacts);
        yield* seed(base, {});
        const webhooks = { mode: "endpoint", public_url: "https://usine.example.com" };
        const refused = {
          entity: InstancePath.make("plugin:github"),
          path: ["secrets", "webhook_secret"],
          code: MessageCode.make("github.webhook_secret_missing"),
          message:
            "webhooks.mode: endpoint requires secrets.webhook_secret to name an environment variable that is set to the GitHub App's webhook secret. usine reads the variable when it starts: after you set it, restart the instance.",
        };

        // Without a mapping, the endpoint is refused at the secret.
        const unmapped = yield* commitPastTimeout(store, [
          entryChange("github", Option.none(), Option.some({ webhooks })),
        ]);
        assert.deepStrictEqual(refusal(unmapped), [refused]);
        // A mapping to a variable that isn't set is refused too.
        const unset = yield* commitPastTimeout(store, [
          entryChange(
            "github",
            Option.none(),
            Option.some({ secrets: { webhook_secret: "UNSET_WEBHOOK_SECRET" }, webhooks }),
          ),
        ]);
        assert.deepStrictEqual(refusal(unset), [refused]);
        // A mapping to a variable that is set is saved.
        const mapped = yield* commitPastTimeout(store, [
          entryChange(
            "github",
            Option.none(),
            Option.some({ secrets: { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" }, webhooks }),
          ),
        ]);
        assert.isTrue(Result.isSuccess(mapped));
      }).pipe(Effect.scoped, Effect.provide(environment)),
  );
});
