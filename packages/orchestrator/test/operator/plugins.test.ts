import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { InstanceScope, PermissionGrant, RequestPermissions } from "@usine/core/access";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, OperationName, PluginName, StreamName } from "@usine/core/plugin";
import { PluginsView } from "@usine/api/configuration";
import { Environment } from "@usine/core/expression";
import { definePlugin } from "@usine/plugin";
import { HostPattern, SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import sentryPlugin from "@usine/plugin-sentry";
import { webhookPlugin } from "@usine/plugin-webhook";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { LoadedPlugins, type PluginLoad } from "../../src/plugins/loaded/loaded.ts";
import { PluginPreflights } from "../../src/plugins/preflight/preflight.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { OperatorPlugins } from "../../src/operator/plugins/plugins.ts";
import { toApiError } from "../../src/operator/api-errors.ts";
import type { AnyPlugin } from "../../src/plugins/registry.ts";
import { fixedConfigLayer, fixedInstanceLayer } from "../support/current-instance.ts";

/** The value of the token's variable, which no answer may hold. */
const SECRET_VALUE = "sntrys_value-that-must-never-be-served";

const sentry = definePlugin({
  name: PluginName.make("sentry"),
  settings: Schema.Struct({ organization: Schema.String }),
  secrets: [
    { id: SecretId.make("token"), description: "The Sentry auth token.", required: true },
    { id: SecretId.make("client_secret"), description: "The client secret.", required: false },
  ],
  egress: [HostPattern.make("*.sentry.io")],
  uses: [HostServiceName.make("github")],
  streams: [
    {
      name: StreamName.make("sentry.issue"),
      label: "Sentry issue",
      settings: Schema.Struct({ project: Schema.String }),
      settingFields: [],
      environment: Environment.make({ types: [], variables: [] }),
      condition: "required",
      repository: "source",
      subject: "none",
      labels: false,
      pullRequest: false,
      backfill: false,
      loopKeys: [],
    },
  ],
  factoryEvents: ["run.closed", "need.opened", "need.closed"],
  webhook: Option.none(),
  checkSettings: Option.none(),
  layer: Layer.merge(Operations.none, Layer.succeed(Sources, { source: Option.none() })),
  messages: [
    {
      code: MessageCode.make("sentry.unreachable"),
      data: Schema.Struct({ host: Schema.String, attempts: Schema.Int }),
      title: Option.some(MessageTemplate.make("{host} is unreachable")),
      template: MessageTemplate.make(
        "usine couldn't reach {host} after {attempts, plural, one {# attempt} other {# attempts}}.",
      ),
    },
    {
      code: MessageCode.make("sentry.recheck_label"),
      data: Schema.Struct({}),
      title: Option.none(),
      template: MessageTemplate.make("Check again now"),
    },
  ],
  operations: [
    {
      name: OperationName.make("sentry.recheck"),
      label: MessageCode.make("sentry.recheck_label"),
      parameters: Schema.Struct({}),
      permission: "operate",
      scope: "instance",
      confirm: false,
    },
  ],
});

const origin = (name: string, bundled = false) => ({
  name: PluginName.make(name),
  bundled,
  package: bundled ? `@usine/plugin-${name}` : `usine-plugin-${name}`,
  version: Option.some("1.2.0"),
});

const loads: ReadonlyArray<PluginLoad> = [
  {
    _tag: "Loaded",
    origin: origin("sentry"),
    plugin: sentry,
    level: "0.4",
    adapter: Option.none(),
  },
  { _tag: "Refused", origin: origin("old"), reason: "its peer range ^0.3.0 excludes 0.4.0" },
  { _tag: "Failed", origin: origin("broken"), reason: "its import threw", plugin: Option.none() },
];

const instance = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [],
  plugins: {
    sentry: {
      secrets: { token: "SENTRY_AUTH_TOKEN", client_secret: "SENTRY_CLIENT_SECRET" },
      organization: "acme",
    },
  },
}).pipe(
  Effect.map((config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  ),
  Effect.orDie,
);

/** The plugins of `loads`, with `sentry` running and a supervisor that runs its preflight. */
const pluginsLayer = Layer.unwrap(
  Effect.map(instance, (loaded) =>
    OperatorPlugins.layer.pipe(
      Layer.provideMerge(
        Layer.effect(
          PluginSupervisor,
          Effect.map(PluginPreflights, (preflights) =>
            PluginSupervisor.of({
              run: Effect.never,
              preflight: (name) =>
                name === sentry.name
                  ? Effect.asSome(
                      preflights.run(
                        sentry,
                        Effect.succeed({
                          _tag: "Degraded",
                          findings: [
                            {
                              code: MessageCode.make("sentry.unreachable"),
                              data: { host: "sentry.io", attempts: 2 },
                            },
                          ],
                        }),
                      ),
                    )
                  : preflights.last(name),
            }),
          ),
        ),
      ),
      Layer.provideMerge(PluginPreflights.layer),
      Layer.provide(
        Layer.mergeAll(
          fixedInstanceLayer(loaded),
          LoadedPlugins.layer(loads),
          Layer.effect(
            TriggerSources,
            Effect.gen(function* () {
              const none = yield* TriggerSources;
              return { ...none, attached: Effect.succeed(new Set([sentry.name])) };
            }),
          ).pipe(Layer.provide(TriggerSources.empty)),
        ),
      ),
    ),
  ),
);

/** The plugins of `loads` without a runtime, as in setup mode. */
const setupLayer = Layer.unwrap(
  Effect.map(instance, (loaded) =>
    OperatorPlugins.layer.pipe(
      Layer.provide(Layer.merge(fixedInstanceLayer(loaded), LoadedPlugins.layer(loads))),
    ),
  ),
);

const environment = ConfigProvider.fromUnknown({ SENTRY_AUTH_TOKEN: SECRET_VALUE });

/** Returns the hosts that the view shows for `plugin`, whose entry has `settings`. */
const shownHosts = Effect.fn("shownHosts")(function* (
  plugin: AnyPlugin,
  settings: Schema.JsonObject,
) {
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [],
    plugins: { [plugin.name]: settings },
  });
  const load: PluginLoad = {
    _tag: "Loaded",
    origin: origin(plugin.name),
    plugin,
    level: "0.4",
    adapter: Option.none(),
  };
  const view = yield* Effect.flatMap(OperatorPlugins, (plugins) => plugins.view).pipe(
    Effect.provide(
      OperatorPlugins.layer.pipe(
        Layer.provide(Layer.merge(fixedConfigLayer(config), LoadedPlugins.layer([load]))),
      ),
    ),
  );
  return view.plugins[0]?.manifest?.egress;
});

const encoded = Schema.encodeEffect(Schema.fromJsonString(PluginsView));

describe("OperatorPlugins", () => {
  it.effect("lists each plugin with its load, manifest, and reach, and no secret value", () =>
    Effect.gen(function* () {
      const plugins = yield* OperatorPlugins;
      const view = yield* plugins.view;
      assert.include(view.trust.message, "Plugins run in the server process");
      assert.strictEqual(
        view.agentOperations.message,
        "Agents can only call operations explicitly listed on their token.",
      );
      assert.deepStrictEqual(
        view.plugins.map(({ name, load, running }) => [name, load, running]),
        [
          ["sentry", "Loaded", true],
          ["old", "Refused", false],
          ["broken", "Failed", false],
        ],
      );
      const [loaded, refused, failed] = view.plugins;
      assert.strictEqual(loaded?.level, "0.4");
      assert.strictEqual(loaded?.version, "1.2.0");
      const manifest = loaded?.manifest;
      assert.isNotNull(manifest);
      assert.deepStrictEqual(manifest?.secrets, [
        {
          id: "token",
          description: "The Sentry auth token.",
          required: true,
          variable: "SENTRY_AUTH_TOKEN",
          set: true,
        },
        {
          id: "client_secret",
          description: "The client secret.",
          required: false,
          variable: "SENTRY_CLIENT_SECRET",
          set: false,
        },
      ]);
      assert.deepStrictEqual(manifest?.egress, ["*.sentry.io"]);
      assert.deepStrictEqual(manifest?.settings.required, ["organization"]);
      assert.deepStrictEqual(
        manifest?.streams.map(({ name }) => name),
        ["sentry.issue"],
      );
      assert.deepStrictEqual(
        manifest?.uses.map(({ service, sentence }) => [service, sentence.message]),
        [["github", "Uses the instance GitHub identity."]],
      );
      assert.deepStrictEqual(
        manifest?.factoryEvents.map(({ event, sentence }) => [event, sentence.message]),
        [
          ["run.closed", "Notified when runs close."],
          ["need.opened", "Notified when attention items open."],
          ["need.closed", "Notified when attention items close."],
        ],
      );
      assert.deepStrictEqual(manifest?.operations, [
        {
          name: OperationName.make("sentry.recheck"),
          label: "Check again now",
          permission: "operate",
          scope: "instance",
          confirm: false,
        },
      ]);
      assert.deepStrictEqual(loaded?.can.runPreflight, { allowed: true });
      assert.strictEqual(refused?.reason, "its peer range ^0.3.0 excludes 0.4.0");
      assert.isNull(refused?.manifest);
      assert.isFalse(refused?.can.runPreflight.allowed);
      assert.strictEqual(failed?.reason, "its import threw");
      const json = yield* encoded(view);
      assert.notInclude(json, SECRET_VALUE);
    }).pipe(
      Effect.provide(pluginsLayer),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
    ),
  );

  // Catches a setting's name shown as a host, and a host lost to an entry that doesn't decode.
  it.effect.each<readonly [string, AnyPlugin, Schema.JsonObject, ReadonlyArray<string>]>([
    [
      "the entry's URL",
      sentryPlugin,
      { organization: "acme", projects: ["web"], base_url: "https://sentry.acme.dev:9000/x" },
      ["sentry.acme.dev"],
    ],
    [
      "the default without a value",
      sentryPlugin,
      { organization: "acme", projects: ["web"] },
      ["sentry.io"],
    ],
    [
      "the entry's URL when another setting is missing",
      sentryPlugin,
      { base_url: "https://sentry.acme.dev" },
      ["sentry.acme.dev"],
    ],
    ["the default when another setting is missing", sentryPlugin, {}, ["sentry.io"]],
    [
      "nothing for a value that isn't a URL",
      sentryPlugin,
      { organization: "acme", projects: ["web"], base_url: "sentry" },
      [],
    ],
    ["nothing without a value or a default", webhookPlugin, {}, []],
    [
      "each host of a table once",
      webhookPlugin,
      {
        endpoints: {
          deploys: { url: "https://hooks.acme.dev/deploys" },
          alerts: { url: "https://hooks.acme.dev/alerts" },
          chat: { url: "https://chat.acme.dev" },
        },
      },
      ["hooks.acme.dev", "chat.acme.dev"],
    ],
  ])("shows as the host of a setting %s", ([, plugin, settings, hosts]) =>
    Effect.map(shownHosts(plugin, settings), (shown) => assert.deepStrictEqual(shown, hosts)),
  );

  // Catches one plugin's broken settings schema that fails the page of every plugin.
  it.effect("keeps the fixed hosts of a plugin whose settings schema throws", () =>
    Effect.gen(function* () {
      const throwing = definePlugin({
        ...sentry,
        settings: Schema.Struct({
          organization: Schema.String.check(
            Schema.makeFilter(() => {
              throw new Error("a bug in the plugin");
            }),
          ),
        }),
        egress: [HostPattern.make("*.sentry.io"), { setting: "organization" }],
      });
      const shown = yield* shownHosts(throwing, { organization: "https://sentry.acme.dev" });
      assert.deepStrictEqual(shown, ["*.sentry.io"]);
    }),
  );

  it.effect("runs a plugin's preflight on demand and shows it as the last one", () =>
    Effect.gen(function* () {
      const plugins = yield* OperatorPlugins;
      const result = yield* plugins.preflight(sentry.name);
      assert.strictEqual(result?.outcome, "Degraded");
      assert.deepStrictEqual(
        result?.findings.map(({ code, message }) => [code, message]),
        [["sentry.unreachable", "usine couldn't reach sentry.io after 2 attempts."]],
      );
      const view = yield* plugins.view;
      assert.strictEqual(view.plugins[0]?.preflight?.outcome, "Degraded");
      const json = yield* encoded(view);
      assert.notInclude(json, SECRET_VALUE);
      const unknown = yield* Effect.flip(plugins.preflight(PluginName.make("missing")));
      assert.strictEqual(unknown._tag, "PluginNotFoundError");
    }).pipe(
      Effect.provide(pluginsLayer),
      Effect.provideService(ConfigProvider.ConfigProvider, environment),
    ),
  );

  it.effect("shows no plugin to a member who isn't instance admin", () =>
    Effect.gen(function* () {
      const plugins = yield* OperatorPlugins;
      const view = yield* plugins.view.pipe(
        Effect.provideService(RequestPermissions, [
          PermissionGrant.make({ permission: "read", scope: InstanceScope.make() }),
        ]),
      );
      assert.deepStrictEqual(view.plugins, []);
    }).pipe(Effect.provide(pluginsLayer)),
  );

  it.effect("refuses a preflight when no plugin runs, as in setup mode", () =>
    Effect.gen(function* () {
      const plugins = yield* OperatorPlugins;
      const refused = yield* Effect.flip(plugins.preflight(sentry.name));
      assert(refused._tag === "BackendUnavailableError", refused._tag);
      const answer = toApiError(refused, "operator.runPluginPreflight");
      assert.deepStrictEqual(answer.data, { feature: "plugins" });
      assert.strictEqual(answer.message, "No plugin runs until the server's runtime starts.");
      const view = yield* plugins.view;
      assert.deepStrictEqual(
        view.plugins.map(({ running, preflight }) => [running, preflight]),
        [
          [false, null],
          [false, null],
          [false, null],
        ],
      );
    }).pipe(Effect.provide(setupLayer)),
  );
});
