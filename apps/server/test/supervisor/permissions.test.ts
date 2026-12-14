import { WorkflowRerun } from "@usine/core/ci";
import { testViewer } from "../support/viewer.ts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  type AccessScope,
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  type PermissionGrant as Grant,
} from "@usine/core/access";
import {
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  MemberPost,
  MessageBody,
  type PostingCredential,
  PostedWithSession,
  PostedWithToken,
  TurnId,
  TurnMember,
} from "@usine/core/conversation";
import { ActingMember } from "@usine/core/operator";
import {
  allow,
  AllowedOnce,
  settle,
  CallTarget,
  callCeiling,
  OperationCall,
  OperationName,
  type PermissionRequest,
  PermissionRequestId,
  requested,
} from "@usine/core/permission-request";
import { PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { EventId } from "@usine/core/event";
import { Claimed } from "@usine/engine/engine";
import { RunId } from "@usine/core/run";
import { Conversations } from "@usine/orchestrator/conversation";
import { memoryConversationStoreLayer } from "@usine/orchestrator/conversation/memory";
import { Permissions, permissionsLayer } from "@usine/orchestrator/conversation/permissions";
import { memoryPermissionStoreLayer } from "@usine/orchestrator/conversation/permissions/memory";
import { PermissionStore } from "@usine/orchestrator/conversation/permissions/store";
import { ConversationNotFound, ConversationStore } from "@usine/orchestrator/conversation/store";
import {
  CallTargetNotFoundError,
  ConfigurationEditor,
  Operator,
} from "@usine/orchestrator/operator";
import { decodeWriteRequest, needsMoreThanRead } from "@usine/orchestrator/operator/http";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import type { OperationCall as PluginOperationCall } from "@usine/plugin/operation";
import { AttentionView, ReadyOverview } from "@usine/api/overview";
import { OperatorApi } from "@usine/api/operator";
import {
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpRouter } from "effect/http";
import { AuthApi } from "@usine/api/auth";
import { Authentication } from "../../src/auth/authentication.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { OperationId, TokenName } from "../../src/auth/model.ts";
import { apiRoutes } from "../../src/http.ts";
import { apiCatalogs } from "../streams.ts";
import { routedOperatorCall } from "../../src/mcp/http.ts";
import { loadOperatorTools, OperatorToolCatalog, PublishedApi } from "../../src/mcp/tools.ts";
import { operatorOpenApi } from "@usine/api/openapi";
import { ProviderApi } from "@usine/api/providers";
import { SetupApi } from "@usine/api/setup";
import { actingCallsLayer } from "../../src/supervisor/acting.ts";
import { gatedTools } from "../../src/supervisor/toolkit.ts";
import { turnToolkit } from "../../src/supervisor/turns.ts";
import { alice, authFixture } from "../auth/fixture.ts";
import {
  repository,
  supervisedRuntime,
} from "../../../../packages/orchestrator/test/plugins/support.ts";
import {
  project,
  recheck,
  refuse,
  runToolPlugin,
  toolInstance,
  toolPlugin,
} from "../support/tool-plugin.ts";
import { agentText, harness, loopText } from "../configuration-http/support.ts";

const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
const beta = ProjectScope.make({ project: ProjectId.make("beta") });
const grant = (permission: "read" | "operate", scope: AccessScope = alpha) =>
  PermissionGrant.make({ permission, scope });
const aliceMember = TurnMember.make({ id: alice.id, login: alice.login });
const at = DateTime.makeUnsafe(Date.UTC(2026, 10, 19, 9));
const approve = OperationCall.make({
  operation: OperationName.make("approve"),
  summary: "Approve a waiting run",
  arguments: { runId: "run-1" },
  target: CallTarget.make("run run-1"),
  scope: alpha,
  permission: "operate",
});

const answerRequest = ({ id }: PermissionRequest, body: Schema.Json) => ({
  method: "POST" as const,
  url: `/api/conversations/c-1/requests/${id}/answer`,
  body: Option.some(body),
});

interface MemberGrants {
  current: ReadonlyArray<Grant>;
}

/**
 * A configuration editor that resolves only a check of the loop draft `alpha/review`, in project
 * alpha.
 */
const loopCheckEditor = Layer.mock(ConfigurationEditor)({
  resolveWrite: (request) =>
    request.operation === "checkLoop" && request.input === "alpha/review"
      ? Effect.succeed({
          target: CallTarget.make("loop alpha/review"),
          scope: alpha,
          permission: "maintain" as const,
          request,
        })
      : Effect.fail(
          CallTargetNotFoundError.make({ message: "The loop of the call was not found." }),
        ),
});

/**
 * The operator API with an Operator that records approvals and their actor, alice's role bindings
 * from `grants`, the configuration `editor`, and supervisor permissions on in-memory stores. The
 * Operator resolves an approval of run `run-1`, a pause of loop `deploy` as `alpha/deploy`, and a
 * pause of project loop `alpha/review`, all in project alpha, and a cancel of the upgrade on the
 * instance; it finds no other target. Without
 * `editor`, the configuration editor resolves only a check of the loop draft `alpha/review`.
 */
const fixture = (
  grants: MemberGrants,
  editor: Layer.Layer<ConfigurationEditor> = loopCheckEditor,
  plugins: Option.Option<PluginOperations["Service"]> = Option.none(),
) =>
  Effect.gen(function* () {
    const reruns: Array<WorkflowRerun> = [];
    const approvals: Array<{ readonly runId: RunId; readonly actor: Option.Option<string> }> = [];
    const services = yield* authFixture([alice], alice, () => grants.current);
    const link = yield* services.authentication.link;
    const signIn = new URL(link);
    const browser = yield* services.authentication.consumeLink(
      new URLSearchParams(signIn.hash.slice(1)).get("link") ?? "",
      Option.none(),
    );
    const stores = yield* Layer.build(
      Layer.merge(memoryConversationStoreLayer, memoryPermissionStoreLayer),
    );
    const operator = Layer.mock(Operator)({
      viewer: testViewer(),
      overview: Effect.succeed(
        ReadyOverview.make({
          projects: [],
          loops: [],
          needsYou: [],
          dismissedNeeds: [],
          webPages: "all",
        }),
      ),
      rerunWorkflow: (input) =>
        Effect.sync(() => {
          reruns.push(input);
        }),
      runAgain: () =>
        Effect.succeed(
          Claimed.make({ eventId: EventId.make("opened"), runId: RunId.make("new-run") }),
        ),
      approve: (runId) =>
        Effect.map(ActingMember, (actor) => {
          approvals.push({ runId, actor });
        }),
      resolveWrite: (request) => {
        const found = (target: string) =>
          Effect.succeed({
            target: CallTarget.make(target),
            scope: alpha,
            permission: "operate" as const,
            request,
          });
        if (
          request.operation === "rerunWorkflow" &&
          Schema.is(WorkflowRerun)(request.input) &&
          request.input.repository === repository
        )
          return found(`${repository} workflow run ${request.input.workflowRunId} (all jobs)`);
        if (request.operation === "approve" && request.input === "run-1")
          return Effect.map(found(approve.target), (resolution) => ({
            ...resolution,
            effects: [{ kind: "run" as const, id: RunId.make("run-1") }],
          }));
        if (request.operation === "pause" && request.input === "deploy")
          return decodeWriteRequest(request.operation, {
            params: { loop: "alpha/deploy" },
            body: undefined,
          }).pipe(
            Effect.orDie,
            Effect.map((qualified) => ({
              target: CallTarget.make("loop alpha/deploy"),
              scope: alpha,
              permission: "operate" as const,
              request: qualified,
            })),
          );
        if (request.operation === "pauseProjectLoop" && request.input === "alpha/review")
          return found("loop alpha/review");
        if (request.operation === "cancelUpgrade")
          return Effect.succeed({
            target: CallTarget.make("the instance"),
            scope: InstanceScope.make(),
            permission: "admin" as const,
            request,
          });
        return Effect.fail(
          CallTargetNotFoundError.make({ message: "The run of the call was not found." }),
        );
      },
    });
    const permissions = permissionsLayer.pipe(
      Layer.provide(actingCallsLayer),
      Layer.provide(OperatorToolCatalog.layer),
      Layer.provide(Layer.succeedContext(stores)),
      Layer.provide(Layer.succeed(Authentication, services.authentication)),
      Layer.provide([NodeServices.layer, NodeCrypto.layer]),
    );
    // Answers go to the permissions, as the orchestrator's conversations send them.
    const conversations = Layer.unwrap(
      Effect.gen(function* () {
        const current = yield* Permissions;
        const store = yield* ConversationStore;
        return Layer.mock(Conversations)({
          read: (id) =>
            Effect.flatMap(store.get(id), (found) =>
              Effect.fromOption(found).pipe(
                Effect.mapError(() => ConversationNotFound.make({ conversation: id })),
              ),
            ),
          answer: (id, request, answer, by) =>
            current.answer(id, request, answer, by, () => Effect.void),
        });
      }),
    ).pipe(Layer.provide(Layer.succeedContext(stores)));
    const authenticated = authenticatedRoutes(services);
    const routes = Layer.mergeAll(
      apiRoutes.pipe(Layer.provide(apiCatalogs), Layer.provide(authenticated.guard.layer)),
      authenticated.routes,
    ).pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          operator,
          editor,
          Layer.provideMerge(conversations, permissions),
          Option.match(plugins, {
            onNone: () => Layer.empty,
            onSome: (operations) => Layer.succeed(PluginOperations, operations),
          }),
        ),
      ),
    );
    const context = yield* Layer.build(Layer.provideMerge(routes, HttpRouter.layer));
    const router = Context.get(context, HttpRouter.HttpRouter);
    const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
    const tools = yield* loadOperatorTools(document);
    const session = browser.secret;
    const request = (secret: Redacted.Redacted<string>) =>
      routedOperatorCall(router, {
        authorization: `Bearer ${Redacted.value(secret)}`,
      });
    const operatorService = yield* Layer.build(operator).pipe(
      Effect.map((built) => Context.get(built, Operator)),
    );
    const editorService = yield* Layer.build(editor).pipe(
      Effect.map((built) => Context.get(built, ConfigurationEditor)),
    );
    // A turn's tools in `scope` for a message posted with `credential`; each call of a gated
    // tool lands in `calls` as a waiting request. Without `ceiling`, the turn keeps the posting
    // credential's operation ceiling, as `TurnAccess.open` does.
    const toolsOfTurn = (
      scope: AccessScope,
      ceiling?: Option.Option<ReadonlyArray<OperationId>>,
      credential: PostingCredential = PostedWithSession.make({}),
      outcomes: ReadonlyArray<PermissionRequest> = [],
    ) =>
      Effect.gen(function* () {
        const posting = yield* services.authentication.postingAccess(alice.id, credential);
        const secret = yield* services.authentication.turnCredential(alice.id, scope, credential);
        const calls: Array<OperationCall> = [];
        const toolkit = yield* turnToolkit(
          {
            tools,
            document,
            plugins,
            router,
            authentication: services.authentication,
            operator: operatorService,
            editor: editorService,
          },
          secret,
          ceiling ?? posting.operations,
          {
            outcomes,
            call: (call, toolCall) =>
              Effect.sync((): PermissionRequest => {
                calls.push(call);
                return requested({
                  id: PermissionRequestId.make("r-1"),
                  conversation: ConversationId.make("c-1"),
                  audience: scope,
                  turn: TurnId.make("t-1"),
                  toolCall,
                  call,
                  requestedAt: at,
                });
              }),
          },
          posting.pluginOperations,
        );
        // Calls the tool `name` as the model does and returns the text that the model reads.
        const handle = (name: string, params: Schema.Json) =>
          Effect.gen(function* () {
            const built = yield* toolkit.toolkit;
            const result = yield* built
              .handle(name, params, "call-1")
              .pipe(Stream.unwrap, Stream.runLast, Effect.result);
            return Result.isFailure(result)
              ? String(result.failure)
              : Option.match(result.success, {
                  onNone: () => "",
                  onSome: ({ result: text }) => String(text),
                });
          }).pipe(Effect.provide(toolkit.handlers));
        return { names: Object.keys(toolkit.toolkit.tools), handle, calls };
      });
    return { approvals, reruns, services, stores, tools, session, request, toolsOfTurn };
  });

/**
 * Stores a conversation in `scope` with a turn, whose message was posted with `credential`, and a
 * waiting request of `call`.
 */
const waitingRequest = (
  stores: Context.Context<ConversationStore | PermissionStore>,
  call: OperationCall = approve,
  scope: AccessScope = alpha,
  credential: PostingCredential = PostedWithSession.make({}),
) =>
  Effect.gen(function* () {
    const conversations = Context.get(stores, ConversationStore);
    const conversation = Conversation.make({
      id: ConversationId.make("c-1"),
      title: ConversationTitle.make("Approve run 1"),
      scope,
      anchor: Option.none(),
      createdBy: alice.login,
      createdAt: at,
    });
    yield* conversations.create(
      conversation,
      MemberPost.make({
        conversation: conversation.id,
        turn: TurnId.make("t-1"),
        member: aliceMember,
        credential,
        format: defaultFormat,
        body: MessageBody.make("Approve run 1"),
        reply: defaultFormat,
        at,
      }),
    );
    const request = requested({
      id: PermissionRequestId.make("r-1"),
      conversation: conversation.id,
      audience: scope,
      turn: TurnId.make("t-1"),
      toolCall: Option.some("call-1"),
      call,
      requestedAt: at,
    });
    yield* Context.get(stores, PermissionStore).create(request, Option.none());
    return request;
  });

describe("a supervisor turn's calls that need more than read", () => {
  it.effect("reads a follow-up's stored result by request ID without running the call again", () =>
    Effect.gen(function* () {
      const { toolsOfTurn, stores, approvals } = yield* fixture({
        current: [grant("read"), grant("operate")],
      });
      const waiting = yield* waitingRequest(stores);
      const allowed = allow(waiting, AllowedOnce.make({ by: aliceMember, at }));
      const result = "stored".repeat(3000);
      const outcome = settle(allowed, at, { _tag: "Succeeded", result });
      const followUp = yield* toolsOfTurn(alpha, Option.none(), PostedWithSession.make({}), [
        outcome,
      ]);
      const read = yield* followUp.handle("readPermissionResult", { request: waiting.id });
      assert.strictEqual(read, result);
      const other = yield* followUp.handle("readPermissionResult", { request: "other" });
      assert.include(other, "no result");
      assert.isEmpty(approvals);
    }).pipe(Effect.scoped),
  );

  it.effect("go to the turn's requests and never run with the turn's credential", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read"), grant("operate")] };
      const { approvals, tools, toolsOfTurn } = yield* fixture(grants);
      const { names, handle, calls } = yield* toolsOfTurn(alpha);
      const operations = tools
        .filter(({ name }) => names.includes(name))
        .map(({ operationId }) => operationId);
      const refused = [
        ...Object.keys(AuthApi.endpoints).map((name) => `${AuthApi.identifier}.${name}`),
        ...Object.keys(SetupApi.endpoints).map((name) => `${SetupApi.identifier}.${name}`),
        ...Object.keys(ProviderApi.endpoints).map((name) => `${ProviderApi.identifier}.${name}`),
        ...Object.keys(OperatorApi.groups.conversation.endpoints).map(
          (name) => `conversation.${name}`,
        ),
      ];
      assert.lengthOf(operations, names.length);
      assert.isTrue(operations.every((operation) => operation.startsWith("operator.")));
      assert.isEmpty(
        operations.filter((operation) => refused.includes(operation)),
        "members, tokens, logins, setup, authentication, and conversations have no tool",
      );
      assert.include(names, "approve");
      const stored = yield* handle("approve", { runId: "run-1" });
      assert.include(stored, "stored permission request r-1");
      assert.deepStrictEqual(calls[0]?.effects, [{ kind: "run", id: RunId.make("run-1") }]);
      yield* handle("pause", { loop: "deploy" });
      yield* handle("pauseProjectLoop", { project: "alpha", loop: "review" });
      yield* handle("checkLoop", { body: { name: "alpha/review", value: {} } });
      assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
        calls.map(({ operation, target, scope, permission }) => [
          operation,
          target,
          scope,
          permission,
        ]),
        [
          ["approve", "run run-1", alpha, "operate"],
          ["pause", "loop alpha/deploy", alpha, "operate"],
          ["pauseProjectLoop", "loop alpha/review", alpha, "operate"],
          ["checkLoop", "loop alpha/review", alpha, "maintain"],
        ],
      );
      assert.deepStrictEqual(
        calls[1]?.arguments,
        { loop: "alpha/deploy" },
        "a short loop name is stored as the loop that the request showed",
      );
      assert.deepStrictEqual(
        calls[2]?.arguments,
        { project: "alpha", loop: "review" },
        "a project loop's path names its project already",
      );
      const elsewhere = yield* handle("approve", { runId: "run-9" });
      assert.strictEqual(elsewhere, "The run of the call was not found.");
      const invalid = yield* handle("resolveFailure", { runId: "run-1" });
      assert.match(invalid, /^The arguments are invalid:/);
      const draft = yield* handle("checkLoop", { body: { name: "alpha/review" } });
      assert.match(draft, /^The arguments are invalid:/);
      assert.lengthOf(calls, 4, "an unreadable target or invalid arguments make no request");
      assert.isEmpty(approvals, "nothing ran");
    }).pipe(Effect.scoped),
  );

  it.effect("reruns a workflow only after the member grants permission for its project", () =>
    Effect.gen(function* () {
      const { reruns, request, session, stores, toolsOfTurn } = yield* fixture({
        current: [grant("read"), grant("operate")],
      });
      const { handle, calls } = yield* toolsOfTurn(alpha);
      const body = { repository, workflowRunId: 43098104121, failedOnly: false };
      const stored = yield* handle("rerunWorkflow", { body });
      assert.include(stored, "stored permission request");
      assert.isEmpty(reruns);
      const [call] = calls;
      assert(call !== undefined);
      assert.deepStrictEqual(call.arguments, { body });
      const waiting = yield* waitingRequest(stores, call);
      const allowed = yield* request(session)(answerRequest(waiting, { answer: "always" }));
      assert.strictEqual(allowed.status, 200, allowed.text);
      assert.include(allowed.text, '"_tag":"Ran"');
      assert.deepStrictEqual(
        reruns.map((input) => ({ ...input })),
        [body],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("include every operation that needs operate, maintain, or admin", () =>
    Effect.gen(function* () {
      const { tools, toolsOfTurn } = yield* fixture({ current: administratorPermissions });
      assert.deepStrictEqual(
        (["public", "read", "operate", "maintain", "admin"] as const).map(needsMoreThanRead),
        [false, false, true, true, true],
      );
      const writes = tools
        .filter(({ permission }) => ["operate", "maintain", "admin"].includes(permission))
        .map(({ name }) => name);
      const gated = gatedTools(tools, Option.none()).map(({ name }) => name);
      assert.deepStrictEqual(gated, writes);
      assert.includeMembers(gated, ["cancelUpgrade", "dismissNeed", "runWorkerPreflight"]);
      const { names, handle, calls } = yield* toolsOfTurn(InstanceScope.make());
      assert.includeMembers(names, gated, "an instance admin's turn offers every gated tool");
      const stored = yield* handle("cancelUpgrade", {});
      assert.include(stored, "stored permission request r-1");
      assert.deepStrictEqual<ReadonlyArray<ReadonlyArray<unknown>>>(
        calls.map(({ operation, target, scope, permission }) => [
          operation,
          target,
          scope,
          permission,
        ]),
        [["cancelUpgrade", "the instance", InstanceScope.make(), "admin"]],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("are offered only within the posting token's operation ceiling", () =>
    Effect.gen(function* () {
      const { toolsOfTurn } = yield* fixture({ current: [grant("read"), grant("operate")] });
      const { names } = yield* toolsOfTurn(
        alpha,
        Option.some([OperationId.make("operator.approve")]),
      );
      assert.include(names, "approve");
      assert.notInclude(names, "retry");
    }).pipe(Effect.scoped),
  );

  it.effect("lists a request in attention only while the reader can answer it", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read")] };
      const { request, session, stores, services } = yield* fixture(grants);
      const waiting = yield* waitingRequest(stores);
      const attention = (secret: Redacted.Redacted<string>) =>
        request(secret)({
          method: "GET",
          url: "/api/views/attention",
          body: Option.none(),
        }).pipe(
          Effect.flatMap(({ text }) =>
            Schema.decodeEffect(Schema.fromJsonString(AttentionView))(text),
          ),
          Effect.map(({ needsYou }) => needsYou),
        );
      const hidden = yield* attention(session);
      assert.isEmpty(hidden);
      grants.current = [grant("read", beta), grant("operate")];
      const unreadable = yield* attention(session);
      assert.isEmpty(unreadable, "the reader can't open the conversation");
      grants.current = [grant("read"), grant("operate", beta)];
      const elsewhere = yield* attention(session);
      assert.isEmpty(elsewhere, "the reader can operate only in beta");
      grants.current = [grant("read"), grant("operate")];
      const operations = [
        OperationId.make("views.attention"),
        OperationId.make("conversation.answerRequest"),
        OperationId.make("conversation.conversation"),
        OperationId.make("operator.approve"),
      ];
      const deviceAttention = (name: string, allowed: ReadonlyArray<OperationId>) =>
        services.authentication
          .createToken(Redacted.value(session), {
            name: TokenName.make(name),
            scopes: grants.current,
            operations: Option.some(allowed),
            pluginOperations: [],
            expiresAt: Option.none(),
          })
          .pipe(Effect.flatMap(({ secret }) => attention(secret)));
      const visible = yield* attention(session);
      const unrestricted = yield* deviceAttention("All operations", operations);
      assert.deepStrictEqual(unrestricted, visible);
      for (const missing of [
        "conversation.answerRequest",
        "conversation.conversation",
        "operator.approve",
      ]) {
        const limited = yield* deviceAttention(
          `Without ${missing}`,
          operations.filter((operation) => operation !== missing),
        );
        assert.isEmpty(limited, `the token lacks ${missing}`);
      }
      const [need] = visible;
      if (need?._tag !== "PermissionRequestNeed") return assert.fail("Missing permission request");
      assert.deepStrictEqual([need.conversation, need.request], [waiting.conversation, waiting.id]);
      assert.include(need.notice.message, approve.target);
      const denied = yield* request(session)(answerRequest(waiting, { answer: "deny" }));
      assert.strictEqual(denied.status, 200);
      const after = yield* attention(session);
      assert.isEmpty(after);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "run once as the member who allowed them, after a 403 for a member without access",
    () =>
      Effect.gen(function* () {
        const grants: MemberGrants = { current: [grant("read")] };
        const { approvals, request, session, stores } = yield* fixture(grants);
        const waiting = yield* waitingRequest(stores);
        const answer = (body: Schema.Json) => request(session)(answerRequest(waiting, body));
        const read = yield* request(session)({
          method: "GET",
          url: "/api/conversations/c-1",
          body: Option.none(),
        });
        assert.include(read.text, '"answerable":false');
        const forbidden = yield* answer({ answer: "once" });
        assert.strictEqual(forbidden.status, 403);
        assert.isEmpty(approvals);
        grants.current = [grant("read"), grant("operate")];
        const allowed = yield* answer({ answer: "always" });
        assert.strictEqual(allowed.status, 200);
        assert.include(allowed.text, '"_tag":"Ran"');
        assert.deepStrictEqual(approvals, [{ runId: "run-1", actor: Option.some("alice") }]);
        const again = yield* answer({ answer: "once" });
        assert.strictEqual(again.status, 409);
        assert.lengthOf(approvals, 1, "a second answer runs nothing");
        const listed = yield* request(session)({
          method: "GET",
          url: "/api/supervisor/grants",
          body: Option.none(),
        });
        assert.include(listed.text, '"applies":true,"revocable":true');
        assert.notInclude(listed.text, "credential");
        grants.current = [grant("read")];
        const refusedRevoke = yield* request(session)({
          method: "DELETE",
          url: `/api/supervisor/grants/${waiting.id}:grant`,
          body: Option.none(),
        });
        assert.strictEqual(refusedRevoke.status, 403);
        const actions = yield* request(session)({
          method: "GET",
          url: "/api/supervisor/actions",
          body: Option.none(),
        });
        assert.include(actions.text, '"AllowedAlways"');
      }).pipe(Effect.scoped),
  );

  it.effect("run with a credential that can call only the allowed operation in its scope", () =>
    Effect.gen(function* () {
      const member = [grant("read"), grant("operate"), grant("read", beta), grant("operate", beta)];
      const { approvals, request, services } = yield* fixture({ current: member });
      const secret = yield* services.authentication.callCredential(
        alice.id,
        PostedWithSession.make({}),
        callCeiling(approve),
        OperationId.make("operator.approve"),
      );
      const access = yield* services.authentication.authenticate(Redacted.value(secret));
      assert.deepStrictEqual(access.permissions, [grant("read"), grant("operate")]);
      const other = yield* request(secret)({
        method: "POST",
        url: "/api/runs/run-1/retry",
        body: Option.none(),
      });
      assert.strictEqual(other.status, 403);
      const members = yield* request(secret)({
        method: "GET",
        url: "/api/members",
        body: Option.none(),
      });
      assert.strictEqual(members.status, 403);
      const allowed = yield* request(secret)({
        method: "POST",
        url: "/api/runs/run-1/approve",
        body: Option.none(),
      });
      assert.strictEqual(allowed.status, 200);
      assert.deepStrictEqual(approvals, [{ runId: "run-1", actor: Option.some("alice") }]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the run opened by runAgain as the call’s effect", () =>
    Effect.gen(function* () {
      const { request, session, stores } = yield* fixture({ current: administratorPermissions });
      const call = OperationCall.make({
        ...approve,
        operation: OperationName.make("runAgain"),
        arguments: { runId: "run-1", body: { agent: "developer", task: "Try again" } },
      });
      const waiting = yield* waitingRequest(stores, call);
      const response = yield* request(session)(answerRequest(waiting, { answer: "once" }));
      assert.strictEqual(response.status, 200);
      const settled = yield* Context.get(stores, PermissionStore).get(waiting.id);
      assert(Option.isSome(settled) && settled.value.state._tag === "Ran");
      assert.deepStrictEqual(settled.value.state.created, { kind: "run", id: "new-run" });
    }).pipe(Effect.scoped),
  );

  it.effect("change configuration with the permission that the entity's kind needs", () =>
    Effect.gen(function* () {
      const { editor } = yield* harness();
      const { request, session, stores, toolsOfTurn } = yield* fixture(
        { current: administratorPermissions },
        Layer.succeed(ConfigurationEditor, editor),
      );
      const { handle, calls } = yield* toolsOfTurn(InstanceScope.make());
      yield* handle("replaceConfigurationEntity", {
        kind: "agent",
        identifier: "developer",
        body: { expected: 1, text: agentText.replace("Implement.", "Implement carefully.") },
      });
      const [call] = calls;
      if (call === undefined) return assert.fail("The write stored no request");
      assert.deepStrictEqual([call.permission, call.scope], ["admin", InstanceScope.make()]);
      const waiting = yield* waitingRequest(stores, call, InstanceScope.make());
      const answered = yield* request(session)(answerRequest(waiting, { answer: "once" }));
      assert.include(answered.text, '"_tag":"Ran"');
      const read = yield* request(session)({
        method: "GET",
        url: "/api/configuration/entities/agent/developer",
        body: Option.none(),
      });
      assert.include(read.text, "Implement carefully.");
      const rule = yield* handle("replaceConfigurationEntity", {
        kind: "rule",
        identifier: "failures",
        body: { expected: 2, value: {} },
      });
      assert.include(rule, "Only a member can change a supervisor rule");
      assert.lengthOf(calls, 1, "a supervisor rule write makes no request");
      const binding = yield* handle("replaceConfigurationEntity", {
        kind: "binding",
        identifier: "escalate",
        body: {
          expected: 2,
          value: { name: "escalate", member: 1, role: "admin", scope: { _tag: "Instance" } },
        },
      });
      assert.include(binding, "Role bindings are member access");
      assert.lengthOf(calls, 1, "a role binding write makes no request");
    }).pipe(Effect.scoped),
  );

  it.effect("resolve a configuration write's target with the turn's read access", () =>
    Effect.gen(function* () {
      const { editor } = yield* harness();
      const { toolsOfTurn } = yield* fixture(
        { current: administratorPermissions },
        Layer.succeed(ConfigurationEditor, editor),
      );
      const write = {
        kind: "loop",
        identifier: "implement",
        body: { expected: 1, text: loopText },
      };
      const project = ProjectScope.make({ project: ProjectId.make("acme-project") });
      const other = yield* toolsOfTurn(
        ProjectScope.make({ project: ProjectId.make("acme-other") }),
      );
      const unreadable = yield* other.handle("replaceConfigurationEntity", write);
      assert.strictEqual(unreadable, "The loop of the call was not found.");
      assert.isEmpty(other.calls, "a target that the turn can't read makes no request");
      const own = yield* toolsOfTurn(project);
      yield* own.handle("replaceConfigurationEntity", write);
      assert.deepStrictEqual(
        own.calls.map(({ target, scope, permission, arguments: stored }) => [
          target,
          scope,
          permission,
          stored.identifier,
        ]),
        [["loop acme-project/implement", project, "maintain", "acme-project/implement"]],
        "a short loop name is stored as the loop that the request showed",
      );
    }).pipe(Effect.scoped),
  );
  it.live(
    "request a plugin's operation, which no standing grant covers, and run it once as the member who answered",
    () =>
      Effect.gen(function* () {
        const pluginCalls = yield* Ref.make<ReadonlyArray<PluginOperationCall>>([]);
        const loaded = yield* toolInstance;
        const { layer } = supervisedRuntime([toolPlugin(pluginCalls)], loaded);
        yield* Effect.gen(function* () {
          yield* runToolPlugin;
          const plugins = yield* PluginOperations;
          const demo = ProjectScope.make({ project });
          const grants: MemberGrants = { current: [grant("read", demo), grant("operate", demo)] };
          const { request, session, stores, toolsOfTurn } = yield* fixture(
            grants,
            loopCheckEditor,
            Option.some(plugins),
          );
          const { names, handle, calls } = yield* toolsOfTurn(demo);
          assert.include(names, "callOperation");
          const stored = yield* handle("callOperation", {
            operation: recheck,
            parameters: { times: "3" },
            repository,
          });
          assert.include(stored, "stored permission request r-1");
          const unknown = yield* handle("callOperation", {
            operation: "tool.missing",
            parameters: {},
            repository,
          });
          assert.match(unknown, /^No loaded plugin offers the operation tool\.missing/);
          const invalid = yield* handle("callOperation", {
            operation: recheck,
            parameters: { times: "often" },
            repository,
          });
          assert.match(invalid, /^The parameters of tool\.recheck/);
          const [call] = calls;
          if (call === undefined) return assert.fail("The call stored no request");
          assert.lengthOf(calls, 1, "an unknown operation or invalid parameters make no request");
          assert.deepStrictEqual(call.effects, [{ kind: "source", id: PluginName.make("tool") }]);
          // The member sees the operation's label, its parameters, and its repository; the
          // permission and the scope come from the operation's descriptor.
          assert.deepStrictEqual(
            [call.operation, call.summary, call.target, call.scope, call.permission],
            [
              "callOperation",
              "Check again",
              'Check again on acme/demo with {"times":"3"}',
              demo,
              "operate",
            ],
          );
          assert.deepStrictEqual(call.arguments, {
            operation: recheck,
            parameters: { times: "3" },
            repository,
          });
          const waiting = yield* waitingRequest(stores, call, demo);
          const answer = (body: Schema.Json) => request(session)(answerRequest(waiting, body));
          const always = yield* answer({ answer: "always" });
          assert.strictEqual(always.status, 400, always.text);
          assert.include(always.text, "conversation.not_grantable");
          const none = yield* Ref.get(pluginCalls);
          assert.isEmpty(none, "a refused answer runs nothing");
          const once = yield* answer({ answer: "once" });
          assert.strictEqual(once.status, 200, once.text);
          assert.include(once.text, '"_tag":"Ran"');
          const ran = yield* Ref.get(pluginCalls);
          assert.deepStrictEqual(
            ran.map(({ parameters, repository: named, caller }) => ({
              parameters,
              repository: Option.getOrNull(named),
              login: String(caller.login),
            })),
            [{ parameters: { times: 3 }, repository, login: "alice" }],
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("offer and run a plugin's operation only when the posting device token lists it", () =>
    Effect.gen(function* () {
      const pluginCalls = yield* Ref.make<ReadonlyArray<PluginOperationCall>>([]);
      const loaded = yield* toolInstance;
      const { layer } = supervisedRuntime([toolPlugin(pluginCalls)], loaded);
      yield* Effect.gen(function* () {
        yield* runToolPlugin;
        const plugins = yield* PluginOperations;
        const demo = ProjectScope.make({ project });
        const scopes = [grant("read", demo), grant("operate", demo)];
        const { request, services, session, stores, toolsOfTurn } = yield* fixture(
          { current: scopes },
          loopCheckEditor,
          Option.some(plugins),
        );
        const declared = new Map([
          [recheck, "operate" as const],
          [refuse, "operate" as const],
        ]);
        // A device token of alice with the operation ceiling `operations` that lists `listed`.
        const deviceToken = (
          name: string,
          listed: ReadonlyArray<typeof recheck>,
          operations: Option.Option<ReadonlyArray<OperationId>> = Option.none(),
        ) =>
          Effect.gen(function* () {
            const { secret } = yield* services.authentication.createToken(
              Redacted.value(session),
              {
                name: TokenName.make(name),
                scopes,
                operations,
                pluginOperations: listed,
                expiresAt: Option.none(),
              },
              declared,
            );
            const access = yield* services.authentication.authenticate(Redacted.value(secret));
            const token = yield* Effect.fromOption(access.token);
            return { secret, posted: PostedWithToken.make({ tokenId: token.id }) };
          });
        const empty = yield* deviceToken("Empty", []);
        const listing = yield* deviceToken("Listing", [recheck]);
        // Its ceiling refuses `operations.callOperation`, so its list doesn't matter.
        const ceilinged = yield* deviceToken(
          "Ceilinged",
          [recheck],
          Option.some([OperationId.make("operator.approve")]),
        );
        const unlisted = yield* toolsOfTurn(demo, undefined, empty.posted);
        assert.notInclude(unlisted.names, "callOperation", "an empty list offers no operation");
        const beyondCeiling = yield* toolsOfTurn(demo, undefined, ceilinged.posted);
        assert.notInclude(
          beyondCeiling.names,
          "callOperation",
          "a ceiling without operations.callOperation offers no operation",
        );
        const listed = yield* toolsOfTurn(demo, undefined, listing.posted);
        assert.include(listed.names, "callOperation");
        const withheld = yield* listed.handle("callOperation", {
          operation: refuse,
          parameters: {},
          repository,
        });
        assert.match(withheld, /^No loaded plugin offers the operation tool\.refuse/);
        const stored = yield* listed.handle("callOperation", {
          operation: recheck,
          parameters: { times: "3" },
          repository,
        });
        assert.include(stored, "stored permission request r-1");
        const [call] = listed.calls;
        if (call === undefined) return assert.fail("The call stored no request");
        assert.lengthOf(listed.calls, 1, "a withheld operation makes no request");
        // An allowed call runs with the credential that answered it, within that token's list.
        const waiting = yield* waitingRequest(stores, call, demo, listing.posted);
        const answered = yield* request(empty.secret)(answerRequest(waiting, { answer: "once" }));
        assert.include(answered.text, '"_tag":"Failed"', answered.text);
        assert.include(answered.text, "access.denied", answered.text);
        const afterAnswer = yield* Ref.get(pluginCalls);
        assert.isEmpty(afterAnswer, "an unlisted operation runs nothing");
        const callWith = (credential: PostingCredential) =>
          Effect.gen(function* () {
            const secret = yield* services.authentication.callCredential(
              alice.id,
              credential,
              callCeiling(call),
              OperationId.make("operations.callOperation"),
              recheck,
            );
            return yield* request(secret)({
              method: "POST",
              url: `/api/operations/${recheck}`,
              body: Option.some({ parameters: {}, repository }),
            });
          });
        const refused = yield* callWith(empty.posted);
        assert.strictEqual(refused.status, 403, refused.text);
        const refusedByCeiling = yield* callWith(ceilinged.posted);
        assert.strictEqual(refusedByCeiling.status, 403, refusedByCeiling.text);
        const afterRefusal = yield* Ref.get(pluginCalls);
        assert.isEmpty(afterRefusal);
        const ran = yield* callWith(listing.posted);
        assert.strictEqual(ran.status, 200, ran.text);
        const afterRun = yield* Ref.get(pluginCalls);
        assert.lengthOf(afterRun, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
