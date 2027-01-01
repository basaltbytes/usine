import { assert, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { StreamCatalog } from "@usine/config/stream";
import { InstanceScope, PermissionGrant, RequestPermissions } from "@usine/core/access";
import { changeBusLayer } from "@usine/core/changes";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { HostServiceName, OperationName, PluginName } from "@usine/core/plugin";
import { PluginPreflightView, PluginsView } from "@usine/api/configuration";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { Operator, OperatorPlugins } from "@usine/orchestrator/operator";
import { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { PluginSupervisor } from "@usine/orchestrator/plugins/supervisor";
import { definePlugin } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { catalogPools } from "../../../packages/orchestrator/test/support/pools.ts";
import { apiRoutes } from "../src/http.ts";
import { operationPermission, operatorOpenApi } from "@usine/api/openapi";

/** The variable that the fixture plugin's entry maps its token to, set only in this test. */
const TOKEN_VARIABLE = "USINE_TEST_PLUGINS_HTTP_TOKEN";
/** The token's value, which no response may hold. */
const TOKEN_VALUE = "plugin-token-value-that-no-response-holds";

const echo = definePlugin({
  name: PluginName.make("echo"),
  settings: Schema.Struct({ greeting: Schema.String }),
  secrets: [{ id: SecretId.make("token"), description: "The echo token.", required: true }],
  egress: [],
  uses: [HostServiceName.make("github")],
  streams: [],
  factoryEvents: [],
  messages: [
    {
      code: MessageCode.make("echo.ping_now_label"),
      data: Schema.Struct({}),
      title: Option.none(),
      template: MessageTemplate.make("Ping now"),
    },
  ],
  webhook: Option.none(),
  operations: [
    {
      name: OperationName.make("echo.ping_now"),
      label: MessageCode.make("echo.ping_now_label"),
      parameters: Schema.Struct({}),
      permission: "operate",
      scope: "instance",
      confirm: false,
    },
  ],
  checkSettings: Option.none(),
  layer: Layer.merge(Operations.none, Layer.succeed(Sources, { source: Option.none() })),
});

const instance = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [],
  plugins: { echo: { secrets: { token: TOKEN_VARIABLE }, greeting: "hello" } },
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

/**
 * The Operator's plugin members, on the plugin `echo`, whose preflight passes, and the viewer that
 * the reads personalize their `can` with.
 */
const backend = Layer.unwrap(
  Effect.map(instance, (loaded) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const plugins = yield* OperatorPlugins;
        return Layer.mock(Operator)({
          plugins: plugins.view,
          runPluginPreflight: plugins.preflight,
          viewer: (caller) =>
            Effect.gen(function* () {
              const grants = yield* RequestPermissions;
              return { ...caller, grants, instance: loaded, pluginOperations: new Map() };
            }),
        });
      }),
    ).pipe(
      Layer.provide(OperatorPlugins.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CurrentInstance, {
            get: Effect.succeed(loaded),
            changes: Stream.make(loaded),
            commit: () => Effect.die("unused"),
            reload: Effect.die("unused"),
            writes: Effect.succeed([]),
            registerWorkers: () => Effect.void,
          }),
          LoadedPlugins.layer([
            {
              _tag: "Loaded",
              origin: {
                name: echo.name,
                bundled: false,
                package: "usine-plugin-echo",
                version: Option.some("0.1.0"),
              },
              plugin: echo,
              level: "0.4",
              adapter: Option.none(),
            },
          ]),
          Layer.succeed(PluginSupervisor, {
            run: Effect.never,
            preflight: (name) =>
              Effect.map(DateTime.now, (at) =>
                Option.some({ plugin: name, outcome: "Passed" as const, findings: [], at }),
              ),
          }),
        ),
      ),
    ),
  ),
);

const routes = apiRoutes.pipe(
  Layer.provide(Layer.mergeAll(catalogPools, Layer.orDie(StreamCatalog.make([])), changeBusLayer)),
);

/** The server's environment, where the variable of the plugin's token is set. */
const environment = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ [TOKEN_VARIABLE]: TOKEN_VALUE }),
);

const app = (grants: ReadonlyArray<PermissionGrant>) =>
  HttpRouter.toWebHandler(
    routes.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(backend, Layer.succeed(RequestPermissions, grants), environment),
      ),
    ),
    { disableLogger: true },
  );

const admin = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];
const reader = [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })];

/** Sends `request` to an app with `grants`, and returns the status and the body's text. */
const send = (grants: ReadonlyArray<PermissionGrant>, request: Request) =>
  Effect.acquireUseRelease(
    Effect.sync(() => app(grants)),
    (handler) =>
      Effect.flatMap(
        Effect.promise(() => handler.handler(request)),
        (response) =>
          Effect.map(
            Effect.promise(() => response.text()),
            (body) => ({
              status: response.status,
              body,
            }),
          ),
      ),
    (handler) => Effect.promise(() => handler.dispose()),
  );

const decodePlugins = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginsView));
const decodePreflight = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(PluginPreflightView)),
);

it.live(
  "serves the plugins with their reach, a set flag for each secret, and no secret value",
  () =>
    Effect.gen(function* () {
      const { status, body } = yield* send(
        admin,
        new Request("http://127.0.0.1/api/configuration/plugins"),
      );
      assert.strictEqual(status, 200, body);
      assert.notInclude(body, TOKEN_VALUE);
      const view = yield* decodePlugins(body);
      assert.strictEqual(
        view.agentOperations.message,
        "Agents can only call operations explicitly listed on their token.",
      );
      const [plugin] = view.plugins;
      assert.strictEqual(plugin?.name, "echo");
      assert.strictEqual(plugin?.load, "Loaded");
      assert.deepStrictEqual(plugin?.manifest?.secrets, [
        {
          id: "token",
          description: "The echo token.",
          required: true,
          variable: TOKEN_VARIABLE,
          set: true,
        },
      ]);
      assert.strictEqual(
        plugin?.manifest?.uses[0]?.sentence.message,
        "Uses the instance GitHub identity.",
      );
      assert.deepStrictEqual(plugin?.manifest?.operations, [
        {
          name: OperationName.make("echo.ping_now"),
          label: "Ping now",
          permission: "operate",
          scope: "instance",
          confirm: false,
        },
      ]);
      assert.deepStrictEqual(plugin?.can.runPreflight, { allowed: true });
    }),
);

it.live("runs a plugin's preflight on demand for an instance admin only", () =>
  Effect.gen(function* () {
    const post = (name: string) =>
      new Request(`http://127.0.0.1/api/plugins/${name}/preflight`, { method: "POST" });
    const ran = yield* send(admin, post("echo"));
    assert.strictEqual(ran.status, 200, ran.body);
    assert.notInclude(ran.body, TOKEN_VALUE);
    assert.strictEqual((yield* decodePreflight(ran.body))?.outcome, "Passed");
    const missing = yield* send(admin, post("missing"));
    assert.strictEqual(missing.status, 404, missing.body);
    const refused = yield* send(reader, post("echo"));
    assert.strictEqual(refused.status, 403, refused.body);
    const read = yield* send(reader, new Request("http://127.0.0.1/api/configuration/plugins"));
    assert.strictEqual(read.status, 200, read.body);
    assert.deepStrictEqual((yield* decodePlugins(read.body)).plugins, []);
  }),
);

it("lists both plugin endpoints in the OpenAPI document with their permissions", () => {
  const { paths } = operatorOpenApi();
  const list = paths["/api/configuration/plugins"]?.get;
  const preflight = paths["/api/plugins/{name}/preflight"]?.post;
  assert.isDefined(list);
  assert.isDefined(preflight);
  assert.deepStrictEqual(list && operationPermission(list), Option.some("read"));
  assert.deepStrictEqual(preflight && operationPermission(preflight), Option.some("admin"));
});
