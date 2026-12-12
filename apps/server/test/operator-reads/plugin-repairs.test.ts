import { assert, it } from "@effect/vitest";
import { AttentionView, ReadyOverview } from "@usine/api/overview";
import { SourceFailureNeed } from "@usine/api/needs";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { PermissionGrant, ProjectScope, RequestPermissions } from "@usine/core/access";
import { AttentionKey, AttentionRevision } from "@usine/core/attention";
import { allowed } from "@usine/core/can";
import { Notice, OperationAction } from "@usine/core/display";
import { MessageCode } from "@usine/core/message";
import { OperationName, PluginName, SourceFailure } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { Operator } from "@usine/orchestrator/operator";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { TokenName } from "../../src/auth/model.ts";
import { apiRoutes } from "../../src/http.ts";
import { routedOperatorCall } from "../../src/mcp/http.ts";
import { alice, authFixture } from "../auth/fixture.ts";
import { apiCatalogs } from "../streams.ts";

const project = ProjectId.make("demo");
const repository = RepositoryName.make("acme/demo");
const plugin = PluginName.make("tool");
const recheck = OperationName.make("tool.recheck");
const label = MessageCode.make("tool.recheck_label");
const scopes = (["read", "operate"] as const).map((permission) =>
  PermissionGrant.make({ permission, scope: ProjectScope.make({ project }) }),
);

/** An instance whose `acme/demo` belongs to the project `demo`. */
const instance = Schema.decodeEffect(UsineConfig)({
  version: 2,
  repos: [{ name: repository }],
  projects: [{ id: project, name: "Demo", repositories: [repository] }],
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

/** A failure of the plugin `tool` on `acme/demo`, which `tool.recheck` repairs. */
const failure = SourceFailure.make({
  key: "poll:acme/demo",
  code: "tool.unreachable",
  data: {},
  severity: "error",
  title: "The tool is unreachable",
  message: "usine couldn't reach the tool.",
  repository: Option.some(repository),
  loop: Option.none(),
  repairs: [{ _tag: "Operation", operation: recheck, parameters: {} }],
  cause: Option.none(),
});
const overview = ReadyOverview.make({
  projects: [],
  loops: [],
  needsYou: [
    SourceFailureNeed.make({
      id: "source-failure:tool:poll:acme/demo",
      source: plugin,
      failure,
      attention: AttentionKey.make({
        id: "source-failure:tool:poll:acme/demo",
        revision: AttentionRevision.make("1"),
      }),
      projects: [project],
      notice: Notice.make({
        code: MessageCode.make(failure.code),
        data: failure.data,
        severity: failure.severity,
        title: failure.title,
        message: failure.message,
        actions: [
          OperationAction.make({
            label: "Check again",
            operation: recheck,
            parameters: {},
            repository: Option.some(repository),
            confirm: false,
            can: allowed,
          }),
        ],
      }),
      can: { dismissNeed: allowed, undoDismissNeed: allowed },
    }),
  ],
  dismissedNeeds: [],
  webPages: "all",
});

it.effect(
  "refuses a plugin repair's button to a device token without a ceiling that doesn't list the operation",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture([alice], alice, () => scopes);
      const link = yield* services.authentication.link;
      const signIn = new URL(link);
      const browser = yield* services.authentication.consumeLink(
        new URLSearchParams(signIn.hash.slice(1)).get("link") ?? "",
        Option.none(),
      );
      const loaded = yield* instance;
      const operator = Layer.mock(Operator)({
        overview: Effect.succeed(overview),
        viewer: (caller) =>
          Effect.map(Effect.service(RequestPermissions), (grants) => ({
            ...caller,
            grants,
            instance: loaded,
            pluginOperations: new Map([
              [
                recheck,
                {
                  plugin,
                  label: "Check again",
                  descriptor: {
                    name: recheck,
                    label,
                    parameters: Schema.Struct({}),
                    permission: "operate" as const,
                    scope: "repository" as const,
                    confirm: false,
                  },
                },
              ],
            ]),
          })),
      });
      const authenticated = authenticatedRoutes(services);
      const routes = Layer.mergeAll(
        apiRoutes.pipe(Layer.provide(apiCatalogs), Layer.provide(authenticated.guard.layer)),
        authenticated.routes,
      ).pipe(HttpRouter.provideRequest(operator));
      const context = yield* Layer.build(Layer.provideMerge(routes, HttpRouter.layer));
      const router = Context.get(context, HttpRouter.HttpRouter);
      // The `can` of the repair's button, read with a device token of alice that lists `listed`.
      const repairCan = (listed: ReadonlyArray<OperationName>) =>
        Effect.gen(function* () {
          const { secret } = yield* services.authentication.createToken(
            Redacted.value(browser.secret),
            {
              name: TokenName.make(`Lists ${listed.length}`),
              scopes,
              operations: Option.none(),
              pluginOperations: listed,
              expiresAt: Option.none(),
            },
            new Map([[recheck, "operate" as const]]),
          );
          const response = yield* routedOperatorCall(router, {
            authorization: `Bearer ${Redacted.value(secret)}`,
          })({ method: "GET", url: "/api/views/attention", body: Option.none() });
          assert.strictEqual(response.status, 200, response.text + "|");
          const { needsYou } = yield* Schema.decodeEffect(
            AttentionView.pipe(Schema.toCodecJson, Schema.fromJsonString),
          )(response.text);
          const action = needsYou[0]?.notice.actions[0];
          assert(action?._tag === "Operation", response.text);
          return action.can;
        });
      const unlisted = yield* repairCan([]);
      assert(!unlisted.allowed);
      assert.strictEqual(unlisted.reason.code, "access.denied");
      assert.strictEqual(unlisted.reason.data.reason, "token_ceiling");
      assert.strictEqual(unlisted.reason.data.operation, recheck);
      const listed = yield* repairCan([recheck]);
      assert.deepStrictEqual(listed, allowed);
    }).pipe(Effect.scoped),
);
