import { OperatorToolCatalog } from "../../src/mcp/tools.ts";
// @module-tag timing
import { NodeHttpServer } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CreateToken } from "@usine/api/auth";
import {
  administratorPermissions,
  GitHubUserId,
  type PermissionGrant,
  ProjectScope,
  RoleBinding,
} from "@usine/core/access";
import { jsonKey } from "@usine/core/json-key";
import { OperationName } from "@usine/core/plugin";
import { Operator } from "@usine/orchestrator/operator";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import type { OperationCall } from "@usine/plugin/operation";
import { Effect, Layer, Logger, Option, Redacted, Ref, Schema } from "effect";
import { HttpRouter } from "effect/http";
import {
  repository,
  supervisedRuntime,
} from "../../../../packages/orchestrator/test/plugins/support.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { TokenName } from "../../src/auth/model.ts";
import { apiRoutes } from "../../src/http.ts";
import { MCP_PATH, mcpRoutes } from "../../src/mcp/http.ts";
import { authFixture } from "../auth/fixture.ts";
import { apiCatalogs } from "../streams.ts";
import {
  project,
  recheck,
  runToolPlugin,
  toolInstance,
  toolPlugin,
} from "../support/tool-plugin.ts";
import { testViewer } from "../support/viewer.ts";

type JsonObject = Schema.JsonObject;

/** The grants of a member with `role` on the project `demo`. */
const grantsOf = (role: "viewer" | "operator") =>
  RoleBinding.make({
    name: role,
    member: GitHubUserId.make(1),
    role,
    scope: ProjectScope.make({ project }),
  }).permissions;

const ToolList = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
  }),
});
const ToolCall = Schema.Struct({
  result: Schema.Struct({
    isError: Schema.optionalKey(Schema.Boolean),
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
  }),
});
const ApiAnswer = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.String,
    data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

interface LogLine {
  readonly message: unknown;
  readonly fields: unknown;
}

/**
 * Runs `body` with a server whose plugin `tool` runs, and whose member alice holds the grants of
 * `grants`, which `body` may change. `device` creates a token of alice through `POST /api/tokens`.
 */
const withServer = <A, E>(
  body: (server: {
    readonly app: { readonly handler: (request: Request) => Promise<Response> };
    readonly device: (
      scopes: ReadonlyArray<PermissionGrant>,
      pluginOperations: ReadonlyArray<string>,
    ) => Effect.Effect<{ readonly status: number; readonly text: string; readonly secret: string }>;
    readonly calls: Ref.Ref<ReadonlyArray<OperationCall>>;
    readonly logs: ReadonlyArray<LogLine>;
    readonly grant: (grants: ReadonlyArray<PermissionGrant>) => void;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const loaded = yield* toolInstance;
    const { layer } = supervisedRuntime([toolPlugin(calls)], loaded);
    return yield* Effect.gen(function* () {
      yield* runToolPlugin;
      const operations = yield* PluginOperations;
      let grants: ReadonlyArray<PermissionGrant> = administratorPermissions;
      const services = yield* authFixture(undefined, undefined, () => grants);
      const auth = services.authentication;
      const signIn = yield* auth.link;
      const link = new URL(signIn);
      const browser = yield* auth.consumeLink(
        new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      const logs: Array<LogLine> = [];
      const collector = Logger.make<unknown, void>(({ message }) => {
        const [text, fields] = Array.isArray(message) ? message : [message];
        logs.push({ message: text, fields });
      });
      const authenticated = authenticatedRoutes(services);
      const routes = Layer.mergeAll(
        apiRoutes.pipe(Layer.provide(apiCatalogs), Layer.provide(authenticated.guard.layer)),
        mcpRoutes([]).pipe(
          Layer.provide(OperatorToolCatalog.layer),
          Layer.provide(authenticated.guard.layer),
          Layer.provide(NodeHttpServer.layerHttpServices),
        ),
        authenticated.routes,
      ).pipe(
        HttpRouter.provideRequest(
          Layer.merge(
            Layer.mock(Operator)({ viewer: testViewer() }),
            Layer.succeed(PluginOperations, operations),
          ),
        ),
      );
      const logged = HttpRouter.middleware(
        (handler) => handler.pipe(Effect.provide(Logger.layer([collector]))),
        { global: true },
      );
      const app = HttpRouter.toWebHandler(Layer.merge(routes, logged), { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const device = (scopes: ReadonlyArray<PermissionGrant>, listed: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const payload = yield* Schema.encodeEffect(Schema.fromJsonString(CreateToken))({
            name: TokenName.make("Agent"),
            scopes,
            pluginOperations: listed.map((name) => OperationName.make(name)),
          }).pipe(Effect.orDie);
          const response = yield* Effect.promise(() =>
            app.handler(
              new Request("https://usine.example/api/tokens", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  cookie: `usine_session=${Redacted.value(browser.secret)}`,
                  "x-usine-csrf": browser.csrf,
                },
                body: payload,
              }),
            ),
          );
          const text = yield* Effect.promise(() => response.text());
          const secret = Option.getOrElse(
            Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ token: Schema.String })))(
              text,
            ).pipe(Option.map(({ token }) => token)),
            () => "",
          );
          return { status: response.status, text, secret };
        });
      return yield* body({
        app,
        device,
        calls,
        logs,
        grant: (next) => {
          grants = next;
        },
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

/** A JSON-RPC client of `POST /api/mcp` with a device token, which keeps the session. */
const mcpClient = (
  app: { readonly handler: (request: Request) => Promise<Response> },
  token: string,
) => {
  let session: string | undefined;
  let id = 0;
  const post = (body: JsonObject) =>
    Effect.promise(() => {
      const headers = new Headers({
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      });
      if (session !== undefined) {
        headers.set("mcp-session-id", session);
        headers.set("mcp-protocol-version", "2025-06-18");
      }
      return app.handler(
        new Request(`https://usine.example${MCP_PATH}`, {
          method: "POST",
          headers,
          body: jsonKey(body),
        }),
      );
    }).pipe(
      Effect.tap((response) =>
        Effect.sync(() => {
          session ??= response.headers.get("mcp-session-id") ?? undefined;
        }),
      ),
    );
  const request = (method: string, params: JsonObject = {}) =>
    post({ jsonrpc: "2.0", id: ++id, method, params }).pipe(
      Effect.flatMap((response) => Effect.promise(() => response.json())),
    );
  const initialize = request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  }).pipe(Effect.andThen(post({ jsonrpc: "2.0", method: "notifications/initialized" })));
  const listTools = request("tools/list").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ToolList)),
    Effect.map(({ result }) => result.tools),
    Effect.orDie,
  );
  /** Calls `callOperation`, and returns whether the result is an error and the API answer. */
  const callOperation = (args: JsonObject) =>
    request("tools/call", { name: "callOperation", arguments: args }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ToolCall)),
      Effect.flatMap(({ result }) => {
        const text = result.content.map((part) => part.text).join("\n");
        // An error's text starts with a line that sums it up, before the API error's JSON.
        const json = result.isError === true ? text.slice(text.indexOf("\n") + 1) : text;
        return Schema.decodeEffect(ApiAnswer)(json).pipe(
          Effect.map((answer) => ({ isError: result.isError === true, answer, text })),
        );
      }),
      Effect.orDie,
    );
  return { initialize, listTools, callOperation };
};

const recheckCall = { operation: recheck, parameters: { times: "3" }, repository };

describe("the MCP tool callOperation", () => {
  it.live("is absent for a token that lists no plugin operation, and refuses a call of it", () =>
    withServer(({ app, device, calls, logs }) =>
      Effect.gen(function* () {
        const created = yield* device(administratorPermissions, []);
        assert.strictEqual(created.status, 200, created.text);
        const client = mcpClient(app, created.secret);
        yield* client.initialize;
        const tools = yield* client.listTools;
        assert.notInclude(
          tools.map(({ name }) => name),
          "callOperation",
        );
        const called = yield* client.callOperation(recheckCall);
        assert.isTrue(called.isError, called.text);
        assert.deepStrictEqual(called.answer, {
          code: "operation.not_listed",
          data: { operation: recheck },
        });
        const recorded = yield* Ref.get(calls);
        assert.deepStrictEqual(recorded, []);
        assert.include(
          logs.map(({ message }) => message),
          "Operation refused: the token doesn't list it",
        );
      }),
    ),
  );

  it.live(
    "runs a listed operation with its decoded parameters, and logs the member and token",
    () =>
      withServer(({ app, device, calls, logs }) =>
        Effect.gen(function* () {
          const created = yield* device(grantsOf("operator"), [recheck]);
          assert.strictEqual(created.status, 200, created.text);
          const client = mcpClient(app, created.secret);
          yield* client.initialize;
          const tools = yield* client.listTools;
          const tool = tools.find(({ name }) => name === "callOperation");
          assert.isDefined(tool);
          // The description names the operation with its label and the JSON Schema of its parameters.
          assert.include(tool?.description, `- ${recheck}: Check again.`);
          assert.include(tool?.description, '"times"');
          const called = yield* client.callOperation(recheckCall);
          assert.isFalse(called.isError, called.text);
          assert.deepStrictEqual(called.answer, {
            code: "tool.rechecked",
            data: { repository },
          });
          const recorded = yield* Ref.get(calls);
          assert.deepStrictEqual(
            recorded.map(({ parameters, caller }) => ({ parameters, login: String(caller.login) })),
            [{ parameters: { times: 3 }, login: "alice" }],
          );
          assert.deepInclude(logs, {
            message: "Ran an operation",
            fields: { operation: recheck, login: "alice", token: "Agent", code: "tool.rechecked" },
          });
          // A listed operation that the call doesn't name is still refused before any request.
          const other = yield* client.callOperation({ ...recheckCall, operation: "tool.refuse" });
          assert.strictEqual(other.answer.code, "operation.not_listed");
        }),
      ),
  );

  it.live("answers access.denied for a listed operation whose permission the member lost", () =>
    withServer(({ app, device, calls, grant }) =>
      Effect.gen(function* () {
        const created = yield* device(grantsOf("operator"), [recheck]);
        assert.strictEqual(created.status, 200, created.text);
        grant(grantsOf("viewer"));
        const client = mcpClient(app, created.secret);
        yield* client.initialize;
        const called = yield* client.callOperation(recheckCall);
        assert.isTrue(called.isError, called.text);
        assert.strictEqual(called.answer.code, "access.denied");
        const recorded = yield* Ref.get(calls);
        assert.deepStrictEqual(recorded, []);
      }),
    ),
  );
});

describe("a token's plugin operations", () => {
  const refused = (listed: ReadonlyArray<string>, role: "viewer" | "operator") =>
    withServer(({ device, grant }) =>
      Effect.gen(function* () {
        grant(grantsOf(role));
        return yield* device(grantsOf("viewer"), listed);
      }),
    );
  const codeOf = (text: string) =>
    Schema.decodeOption(ApiAnswer)(text).pipe(
      Option.map(({ code }) => code),
      Option.getOrNull,
    );

  it.live("refuses an operation that no loaded plugin declares, or an operation of usine", () =>
    Effect.gen(function* () {
      const missing = yield* refused(["tool.missing"], "operator");
      assert.strictEqual(missing.status, 400, missing.text);
      assert.strictEqual(codeOf(missing.text), "auth.unknown_plugin_operations");
      const core = yield* refused(["usine.retry"], "operator");
      assert.strictEqual(codeOf(core.text), "auth.unknown_plugin_operations");
    }),
  );

  it.live("refuses an operation whose permission the member doesn't hold", () =>
    Effect.gen(function* () {
      const lacking = yield* refused([recheck], "viewer");
      assert.strictEqual(lacking.status, 403, lacking.text);
      assert.strictEqual(codeOf(lacking.text), "auth.plugin_operations_exceeded");
      const held = yield* refused([recheck], "operator");
      assert.strictEqual(held.status, 200, held.text);
    }),
  );
});
