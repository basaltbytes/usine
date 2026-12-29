import { hostToolSet } from "@usine/agents/supervisor";
import { permits, RequestPermissions } from "@usine/core/access";
import type { OperationName as PluginOperationName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import {
  NEEDS_LIMIT,
  TurnAccess,
  TurnAccessError,
  type TurnRequests,
} from "@usine/orchestrator/conversation/access";
import {
  type CallRefusedError,
  type CallResolution,
  type CallTargetNotFoundError,
  ConfigurationEditor,
  Operator,
} from "@usine/orchestrator/operator";
import {
  type CallRequest,
  isWriteRequest,
  needsMoreThanRead,
} from "@usine/orchestrator/operator/http";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { Authentication } from "../auth/authentication.ts";
import { hasFullAccess } from "../auth/full-access.ts";
import { ceilingAdmits, listsPluginOperation, type OperationId } from "../auth/model.ts";
import { routedOperatorCall } from "../mcp/http.ts";
import {
  CALL_OPERATION,
  OperatorToolCatalog,
  operationTool,
  type OperatorTool,
  type PublishedApi,
} from "../mcp/tools.ts";
import { pluginOperationViews } from "../operator/operations.ts";
import { operationCall, pluginOperationCall } from "./calls.ts";
import { watchPosting } from "./posting-watch.ts";
import { type GatedCall, gatedResult, gatedTools, memberOperatorToolkit } from "./toolkit.ts";

/** The most characters of one needs-you entry that a turn's context keeps. */
const NEED_CHARACTERS = 1_000;

const Attention = Schema.fromJsonString(Schema.Struct({ needsYou: Schema.Array(Schema.Json) }));
const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/** What a turn's toolkit needs from the server. */
export interface TurnServices {
  readonly tools: ReadonlyArray<OperatorTool>;
  /** The operator API's document, from which the tool `callOperation` is built. */
  readonly document: PublishedApi;
  /** The operations of the loaded plugins; none in setup. */
  readonly plugins: Option.Option<PluginOperations["Service"]>;
  readonly router: HttpRouter.HttpRouter;
  readonly authentication: Authentication["Service"];
  readonly operator: Operator["Service"];
  readonly editor: ConfigurationEditor["Service"];
}

/**
 * Returns the operator toolkit of a turn whose read-only credential is `secret`: the read tools
 * that the credential allows, answered through the router with it, and the tools that need more
 * than `read` within the posting token's operation `ceiling`. A call of one of those is resolved
 * with the turn's current read access, by the Operator for a write operation and by the
 * configuration editor for a configuration write, and goes to `requests`, which run it under a
 * standing grant or store a permission request; it never reaches the router with the turn's
 * credential.
 *
 * Within a ceiling that admits `operations.callOperation`, the toolkit also offers the tool
 * `callOperation` with every operation of the loaded plugins that needs more than `read`, or,
 * for a posting device token, with those of them that the token lists in `pluginOperations`. A
 * call of it is a request too, whose permission and scope come from the operation's descriptor.
 */
export const turnToolkit = Effect.fn("Supervisor.turnToolkit")(function* (
  services: TurnServices,
  secret: Redacted.Redacted<string>,
  ceiling: Option.Option<ReadonlyArray<OperationId>>,
  requests: TurnRequests,
  pluginOperations: Option.Option<ReadonlyArray<PluginOperationName>>,
) {
  const { authentication, operator, editor } = services;
  const resolution = (
    request: CallRequest,
  ): Effect.Effect<CallResolution<CallRequest>, CallTargetNotFoundError | CallRefusedError> =>
    isWriteRequest(request) ? operator.resolveWrite(request) : editor.resolveWrite(request);
  const current = authentication
    .authenticate(Redacted.value(secret))
    .pipe(Effect.mapError(({ message }) => message));
  // Resolved with the turn's current read access, so a target it can't read is not found.
  const resolve = (request: CallRequest) =>
    current.pipe(
      Effect.flatMap((access) =>
        resolution(request).pipe(
          Effect.provideService(RequestPermissions, access.permissions),
          Effect.mapError(({ message }) => message),
        ),
      ),
    );
  // A plugin's operation on a repository that the turn can't read is not found either.
  const resolveOperation = (
    operation: PluginOperationName,
    parameters: Schema.JsonObject,
    repository: Option.Option<RepositoryName>,
  ) =>
    Option.match(services.plugins, {
      onNone: () => Effect.fail("usine runs the plugins' operations once setup is complete."),
      onSome: (plugins) =>
        plugins.resolve(operation, parameters, repository).pipe(
          Effect.mapError(({ message }) => message),
          Effect.tap(({ scope }) =>
            current.pipe(
              Effect.flatMap((access) =>
                scope._tag === "Instance" || permits(access.permissions, "read", scope)
                  ? Effect.void
                  : Effect.fail("The repository of the call was not found."),
              ),
            ),
          ),
        ),
    });
  const writes = pluginOperationViews(services.plugins).filter(({ permission }) =>
    needsMoreThanRead(permission),
  );
  const offered = writes.filter(({ name }) => listsPluginOperation(pluginOperations, name));
  const admitted = ceilingAdmits(ceiling, CALL_OPERATION);
  const callOperation =
    offered.length > 0 && admitted
      ? operationTool(
          services.document,
          offered,
          offered.map(({ name }) => name),
          "supervisor",
        )
      : Option.none<OperatorTool>();
  const offeredNames = Option.isSome(callOperation) ? offered.map(({ name }) => name) : [];
  yield* Effect.logInfo("Offered the plugins' operations to the turn", {
    ceiling: Option.isSome(ceiling) ? "listed" : "none",
    callOperationAdmitted: admitted,
    tokenList: Option.isSome(pluginOperations) ? "device_token" : "member",
    offered: offeredNames.join(", "),
    withheld: writes
      .map(({ name }) => name)
      .filter((name) => !offeredNames.includes(name))
      .join(", "),
  });
  const gate: GatedCall = (tool, args, toolCall) =>
    (tool._tag === "CallOperation"
      ? pluginOperationCall(tool, args, resolveOperation)
      : operationCall(tool, args, resolve)
    ).pipe(
      Effect.flatMap((call) =>
        requests.call(call, toolCall).pipe(
          Effect.catchTags({
            CallOutsideScope: ({ message }) => Effect.fail(message),
            PermissionStoreError: ({ operation }) =>
              Effect.logError("Supervisor permission request not stored", {
                tool: tool.name,
                operation,
              }).pipe(Effect.andThen(Effect.fail("usine couldn't store the permission request."))),
          }),
        ),
      ),
      Effect.flatMap(gatedResult),
    );
  return yield* memberOperatorToolkit(
    secret,
    services.tools,
    services.router,
    authentication,
    requests.outcomes,
    [...gatedTools(services.tools, ceiling), ...Option.toArray(callOperation)],
    gate,
  );
});

/**
 * Gives each supervisor turn read access as its member: a read-only credential that is issued
 * when the turn opens, lives only in memory, and ends with the turn; the operator tools of
 * `turnToolkit`; and the needs-you entries that it reads. Every read goes through the router with
 * that credential, so the route policy and audit apply as to the member's own requests. A turn
 * stops when the credential that posted its message is refused.
 */
export const turnAccessLayer = Layer.effect(
  TurnAccess,
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const authentication = yield* Authentication;
    const operator = yield* Operator;
    const editor = yield* ConfigurationEditor;
    const { document, tools } = yield* OperatorToolCatalog;
    const plugins = yield* Effect.serviceOption(PluginOperations);
    const services: TurnServices = {
      tools,
      document,
      plugins,
      router,
      authentication,
      operator,
      editor,
    };
    const postingAccess = (
      ...[member, credential]: Parameters<TurnAccess["Service"]["posterGrants"]>
    ) =>
      authentication
        .postingAccess(member.id, credential)
        .pipe(Effect.mapError(({ message }) => TurnAccessError.make({ message })));
    return TurnAccess.of({
      posterGrants: Effect.fn("Supervisor.posterGrants")(function* (member, credential) {
        yield* Effect.annotateCurrentSpan({ member: member.login });
        const { permissions } = yield* postingAccess(member, credential);
        return permissions;
      }),
      usesComputers: Effect.fn("Supervisor.usesComputers")(function* (member, credential) {
        yield* Effect.annotateCurrentSpan({ member: member.login });
        const posting = yield* postingAccess(member, credential);
        return yield* hasFullAccess(authentication, member.id, posting).pipe(
          Effect.mapError(({ message }) => TurnAccessError.make({ message })),
        );
      }),
      open: Effect.fn("Supervisor.turnAccess")(function* (member, credential, scope, requests) {
        yield* Effect.annotateCurrentSpan({ member: member.login });
        const refused = ({ message }: { readonly message: string }) =>
          TurnAccessError.make({
            message: `usine couldn't act as ${member.login}: ${message}`,
          });
        const posting = yield* postingAccess(member, credential);
        const watch = yield* watchPosting(authentication.postingAccess(member.id, credential));
        const secret = yield* authentication.turnCredential(
          member.id,
          scope,
          credential,
          watch.report,
        );
        const access = yield* authentication
          .authenticate(Redacted.value(secret))
          .pipe(Effect.mapError(refused));
        const toolkit = yield* turnToolkit(
          services,
          secret,
          posting.operations,
          requests,
          posting.pluginOperations,
        ).pipe(Effect.mapError(refused));
        const handlers = yield* Layer.build(toolkit.handlers);
        const response = yield* routedOperatorCall(router, {
          authorization: `Bearer ${Redacted.value(secret)}`,
        })({ method: "GET", url: "/api/views/attention", body: Option.none() }).pipe(
          Effect.mapError(refused),
        );
        if (response.status !== 200)
          return yield* refused({
            message: `reading the attention entries returned ${response.status}`,
          });
        const { needsYou } = yield* Schema.decodeEffect(Attention)(response.text).pipe(
          Effect.mapError(() => refused({ message: "the attention entries could not be read" })),
        );
        const listed = yield* Effect.forEach(needsYou.slice(0, NEEDS_LIMIT), (need) =>
          jsonText(need).pipe(
            Effect.orDie,
            Effect.map((text) => text.slice(0, NEED_CHARACTERS)),
          ),
        );
        yield* Effect.logInfo("Supervisor turn acts as its member", {
          member: member.login,
          grants: access.permissions.length,
          needsYou: needsYou.length,
        });
        return {
          posterGrants: posting.permissions,
          grants: access.permissions,
          needsYou: listed,
          needsTotal: needsYou.length,
          run: (run, turn, observe) =>
            hostToolSet(toolkit.toolkit).pipe(
              Effect.flatMap((tools) =>
                run<typeof toolkit.toolkit.tools>(turn, watch.guard(tools), observe),
              ),
              Effect.provideContext(handlers),
              watch.whileAdmitted,
              Effect.tapErrorTag("TurnAccessError", ({ message }) =>
                Effect.logWarning("Stopped a supervisor session: its posting access was refused", {
                  member: member.login,
                  session: turn.session,
                  reason: message,
                }),
              ),
            ),
        };
      }),
    });
  }),
);
