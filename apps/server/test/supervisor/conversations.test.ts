import { testViewer } from "../support/viewer.ts";
import { assert, describe, it } from "@effect/vitest";
import { LocalProcess } from "@usine/agents/child-host";
import { catalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import { WorkingDirectory } from "@usine/agents/runtime";
import {
  type HostToolResult,
  type HostToolSet,
  hostToolSet,
  type RunSupervisorTurn,
  type SupervisorAnswer,
  SupervisorSeat,
  SupervisorTurn,
} from "@usine/agents/supervisor";
import { StoreFailed } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import {
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  TokenId,
  type PermissionGrant as Grant,
} from "@usine/core/access";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { RanOn } from "@usine/core/computer";
import {
  AttachmentId,
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  MemberPost,
  MessageBody,
  MessageSequence,
  PostedWithSession,
  PostedWithToken,
  type PostingCredential,
  posted,
  restartTurn,
  startTurn,
  TurnId,
  TurnMember,
} from "@usine/core/conversation";
import {
  allow,
  AllowedOnce,
  CallTarget,
  OperationCall,
  OperationName,
  PermissionRequestId,
  requested,
  settle,
} from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { WorkerName } from "@usine/core/worker";
import { TurnAccess } from "@usine/orchestrator/conversation/access";
import {
  Conversations,
  InvalidAttachment,
  SupervisorReady,
} from "@usine/orchestrator/conversation";
import { Permissions } from "@usine/orchestrator/conversation/permissions";
import {
  ConversationRecord,
  ConversationSummary,
  Posted,
  ConversationArchive,
  ReadMarker,
} from "@usine/orchestrator/conversation/store";
import { OperatorApi } from "@usine/api/operator";
import { ReadyOverview } from "@usine/api/overview";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  type Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { HttpRouter } from "effect/http";
import { Authentication } from "../../src/auth/authentication.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { OperationId, TokenName } from "../../src/auth/model.ts";
import type { AuthStore } from "../../src/auth/store.ts";
import { ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import { apiRoutes } from "../../src/http.ts";
import { apiCatalogs } from "../streams.ts";
import { routedOperatorCall } from "../../src/mcp/http.ts";
import { loadOperatorTools, OperatorToolCatalog, PublishedApi } from "../../src/mcp/tools.ts";
import { operatorOpenApi } from "@usine/api/openapi";
import { memberOperatorToolkit } from "../../src/supervisor/toolkit.ts";
import { turnAccessLayer } from "../../src/supervisor/turns.ts";
import { alice, authFixture, localSecret } from "../auth/fixture.ts";

const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
const grant = (permission: "read" | "operate") =>
  PermissionGrant.make({ permission, scope: alpha });
const at = DateTime.makeUnsafe(Date.UTC(2026, 10, 17, 9));
const conversation = Conversation.make({
  id: ConversationId.make("c-1"),
  title: ConversationTitle.make("What needs me?"),
  scope: alpha,
  anchor: Option.none(),
  createdBy: alice.login,
  createdAt: at,
});
const aliceMember = TurnMember.make({ id: alice.id, login: alice.login });
const postOf = (member: TurnMember, credential: PostingCredential, sequence: number) =>
  posted(
    MemberPost.make({
      conversation: conversation.id,
      turn: TurnId.make(`t-${sequence}`),
      member,
      credential,
      format: defaultFormat,
      body: MessageBody.make("What needs me?"),
      reply: defaultFormat,
      at,
    }),
    MessageSequence.make(sequence),
  );

interface MemberGrants {
  current: ReadonlyArray<Grant>;
}

/** An operator API with a fake conversation service; `grants` are the member's, changeable. */
const fixture = (
  grants: MemberGrants = { current: administratorPermissions },
  wrapStore?: (store: AuthStore["Service"]) => AuthStore["Service"],
) =>
  Effect.gen(function* () {
    const posts: Array<PostingCredential> = [];
    const reads: Array<ReadMarker> = [];
    const archives = new Set<number>();
    const services = yield* authFixture([alice], alice, () => grants.current, wrapStore);
    const signIn = yield* services.authentication.link;
    const link = new URL(signIn);
    const browser = yield* services.authentication.consumeLink(
      new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
      Option.none(),
    );
    let issued = 0;
    const token = Effect.fn(function* (
      scopes: ReadonlyArray<Grant>,
      operations: Option.Option<ReadonlyArray<OperationId>> = Option.none(),
      expiresAt: Option.Option<number> = Option.none(),
    ) {
      issued += 1;
      const name = TokenName.make(`Client ${issued}`);
      const created = yield* services.authentication.createToken(Redacted.value(browser.secret), {
        name,
        scopes,
        operations,
        expiresAt,
      });
      const tokens = yield* services.store.tokens(alice.id);
      const stored = tokens.find((candidate) => candidate.name === name);
      if (stored === undefined) return yield* Effect.die(new Error("The token was not stored"));
      return { secret: created.secret, id: stored.id };
    });
    const first = postOf(
      aliceMember,
      PostedWithToken.make({ tokenId: TokenId.make("stored-token-id") }),
      1,
    );
    const second = postOf(aliceMember, PostedWithSession.make({}), 2);
    const isUnread = (member: number) =>
      member === alice.id && !reads.some((read) => read.member === member);
    const conversations = Layer.mock(Conversations)({
      status: Effect.succeed(SupervisorReady.make({})),
      list: (_key, reader) =>
        Effect.succeed([
          ConversationSummary.make({
            conversation,
            lastTurn: Option.some(first.turn),
            running: false,
            lastMessage: Option.some(first.message),
            unread: Option.map(reader, isUnread),
            archived: Option.map(reader, (member) => archives.has(member)),
          }),
        ]),
      unreadCount: (member) => Effect.succeed(isUnread(member) ? 1 : 0),
      markRead: (id, through, member) =>
        Effect.sync(() => {
          const marker = ReadMarker.make({ conversation: id, member, through, at });
          reads.push(marker);
          return marker;
        }),
      archive: (id, member) =>
        Effect.sync(() => {
          const read = { conversation: id, member, through: MessageSequence.make(1), at };
          archives.add(member);
          reads.push(ReadMarker.make(read));
          return ConversationArchive.make(read);
        }),
      unarchive: (_id, member) =>
        Effect.sync(() => {
          archives.delete(member);
        }),
      read: () => {
        const onInstance = RanOn.make({
          place: "instance",
          computer: Option.none(),
          member: second.turn.member.login,
          signIn: Option.none(),
        });
        return Effect.succeed(
          ConversationRecord.make({
            conversation,
            messages: [first.message, second.message],
            turns: [first.turn, restartTurn(startTurn(second.turn, at, onInstance), "replayed")],
          }),
        );
      },
      upload: (_id, { name, mediaType, data }) =>
        Effect.succeed({
          id: AttachmentId.make("c96f9856-8992-4625-9605-b51f7649aef9"),
          name,
          mediaType,
          size: data.byteLength,
        }),
      attachment: (_id, id) =>
        id !== "c96f9856-8992-4625-9605-b51f7649aef9"
          ? Effect.fail(InvalidAttachment.make({ message: "Missing file" }))
          : Effect.succeed({
              reference: { id, name: "test.png", mediaType: "image/png", size: 2 },
              data: new Uint8Array([0, 255]),
            }),
      post: (_id, _message, { member, credential }) =>
        Effect.sync(() => {
          posts.push(credential);
          const next = postOf(member, credential, 2);
          return Posted.make({ message: next.message, turn: next.turn });
        }),
    });
    const authenticated = authenticatedRoutes(services);
    const routes = Layer.mergeAll(
      apiRoutes.pipe(Layer.provide(apiCatalogs), Layer.provide(authenticated.guard.layer)),
      authenticated.routes,
    ).pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(Operator)({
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
          }),
          conversations,
          Layer.mock(Permissions)({ ofConversation: () => Effect.succeed([]) }),
        ),
      ),
    );
    const context = yield* Layer.build(Layer.provideMerge(routes, HttpRouter.layer));
    const router = Context.get(context, HttpRouter.HttpRouter);
    const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
    const tools = yield* loadOperatorTools(document);
    const request = (secret: Redacted.Redacted<string>) =>
      routedOperatorCall(router, { authorization: `Bearer ${Redacted.value(secret)}` });
    // Built on demand: loading the operator tools again is slow.
    const turnAccess = Layer.build(
      turnAccessLayer.pipe(
        Layer.provide(OperatorToolCatalog.layer),
        Layer.provide(Layer.succeed(HttpRouter.HttpRouter, router)),
        Layer.provide(Layer.succeed(Authentication, services.authentication)),
        Layer.provide(Layer.mock(Operator)({ viewer: testViewer() })),
        Layer.provide(Layer.mock(ConfigurationEditor)({})),
      ),
    ).pipe(Effect.map((context) => Context.get(context, TurnAccess)));
    return {
      archives,
      posts,
      reads,
      request,
      router,
      services,
      token,
      tools,
      turnAccess,
    };
  });

const message = { body: "And then?" };
const Turns = Schema.fromJsonString(
  Schema.Struct({ turns: Schema.Array(Schema.Struct({ notice: Schema.Json })) }),
);

describe("conversations over the operator API", () => {
  it.effect(
    "accepts base64 uploads from operators and serves the bytes to conversation readers",
    () =>
      Effect.gen(function* () {
        const { request, token } = yield* fixture();
        const viewer = yield* token([grant("read")]);
        const operator = yield* token([grant("read"), grant("operate")]);
        const url = "/api/conversations/c-1/attachments";
        const post = {
          method: "POST" as const,
          url,
          body: Option.some({ name: "test.png", mediaType: "image/png", data: "AP8=" }),
        };
        const refused = yield* request(viewer.secret)(post);
        assert.strictEqual(refused.status, 403);
        const upload = yield* request(operator.secret)(post);
        assert.strictEqual(upload.status, 200);
        assert.include(upload.text, '"size":2');
        const read = yield* request(viewer.secret)({
          method: "GET",
          url: `${url}/c96f9856-8992-4625-9605-b51f7649aef9`,
          body: Option.none(),
        });
        assert.strictEqual(read.status, 200);
        assert.include(read.text, '"data":"AP8="');
        const missing = yield* request(viewer.secret)({
          method: "GET",
          url: `${url}/e292dc19-8749-4bf8-8112-000000000001`,
          body: Option.none(),
        });
        assert.strictEqual(missing.status, 422);
        assert.include(missing.text, "conversation.invalid_attachment");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "lets a viewer read a project conversation, refuses its post, and takes an operator's",
    () =>
      Effect.gen(function* () {
        const { posts, request, token } = yield* fixture();
        const viewer = yield* token([grant("read")]);
        const read = yield* request(viewer.secret)({
          method: "GET",
          url: "/api/conversations/c-1",
          body: Option.none(),
        });
        assert.strictEqual(read.status, 200);
        const { turns } = yield* Schema.decodeEffect(Turns)(read.text);
        assert.deepStrictEqual(
          turns.map(({ notice }) => notice),
          [
            null,
            {
              code: "conversation.session_restarted",
              data: {},
              message:
                "The supervisor started a new session. Earlier messages were sent again, without tool results.",
            },
          ],
        );
        const refused = yield* request(viewer.secret)({
          method: "POST",
          url: "/api/conversations/c-1/messages",
          body: Option.some(message),
        });
        assert.strictEqual(refused.status, 403);
        assert.isEmpty(posts);
        const operator = yield* token([grant("read"), grant("operate")]);
        const accepted = yield* request(operator.secret)({
          method: "POST",
          url: "/api/conversations/c-1/messages",
          body: Option.some(message),
        });
        assert.strictEqual(accepted.status, 200);
        assert.deepStrictEqual(posts, [PostedWithToken.make({ tokenId: operator.id })]);
      }).pipe(Effect.scoped),
  );

  it.effect("records the posting token by ID and leaves it out of every response", () =>
    Effect.gen(function* () {
      const { posts, request, token } = yield* fixture();
      const operator = yield* token([grant("read"), grant("operate")]);
      const accepted = yield* request(operator.secret)({
        method: "POST",
        url: "/api/conversations/c-1/messages",
        body: Option.some(message),
      });
      const read = yield* request(operator.secret)({
        method: "GET",
        url: "/api/conversations/c-1",
        body: Option.none(),
      });
      assert.deepStrictEqual([accepted.status, read.status], [200, 200]);
      assert.deepStrictEqual(posts, [PostedWithToken.make({ tokenId: operator.id })]);
      for (const response of [accepted, read]) {
        for (const leak of ["credential", "tokenId", "PostedWith", "stored-token-id", operator.id])
          assert.notInclude(response.text, leak);
        assert.include(response.text, '"member":{"id":1,"login":"alice"}');
      }
    }).pipe(Effect.scoped),
  );

  it.effect("lists unread state for the calling member and marks read with a read grant", () =>
    Effect.gen(function* () {
      const { reads, request, token } = yield* fixture();
      const viewer = yield* token([grant("read")]);
      const count = (secret: Redacted.Redacted<string>) =>
        request(secret)({
          method: "GET",
          url: "/api/conversations/unread",
          body: Option.none(),
        });
      const unread = yield* count(viewer.secret);
      assert.strictEqual(unread.status, 200);
      assert.strictEqual(unread.text, '{"count":1}');
      const local = yield* count(Redacted.make(localSecret));
      assert.strictEqual(local.status, 200);
      assert.strictEqual(local.text, '{"count":0}');
      const listed = yield* request(viewer.secret)({
        method: "GET",
        url: "/api/conversations",
        body: Option.none(),
      });
      assert.strictEqual(listed.status, 200);
      assert.include(listed.text, '"unread":true');
      assert.include(listed.text, '"preview":"What needs me?"');
      assert.notInclude(listed.text, "credential");
      const marked = yield* request(viewer.secret)({
        method: "POST",
        url: "/api/conversations/c-1/read",
        body: Option.some({ through: 1 }),
      });
      assert.strictEqual(marked.status, 200);
      assert.deepStrictEqual(
        reads.map(({ conversation, member, through }) => [conversation, member, through]),
        [["c-1", alice.id, 1]],
      );
      assert.notInclude(marked.text, '"member"');
      assert.strictEqual((yield* count(viewer.secret)).text, '{"count":0}');
    }).pipe(Effect.scoped),
  );

  it.effect("archives for a member who can read, and refuses every other credential", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read")] };
      const { archives, request, token } = yield* fixture(grants);
      const viewer = yield* token([grant("read")]);
      const call = (method: "POST" | "DELETE", secret: Redacted.Redacted<string>) =>
        request(secret)({
          method,
          url: "/api/conversations/c-1/archive",
          body: Option.none(),
        });
      const archived = yield* call("POST", viewer.secret);
      assert.strictEqual(archived.status, 200);
      assert.strictEqual(
        archived.text,
        '{"conversation":"c-1","through":1,"at":"2026-11-17T09:00:00.000Z"}',
      );
      const listed = yield* request(viewer.secret)({
        method: "GET",
        url: "/api/conversations",
        body: Option.none(),
      });
      assert.include(listed.text, '"archived":true');
      assert.include(listed.text, '"unread":false');
      const local = Redacted.make(localSecret);
      const withoutMember = yield* call("DELETE", local);
      assert.strictEqual(withoutMember.status, 403);
      assert.include(withoutMember.text, "member_required");
      grants.current = [];
      const withoutRead = yield* call("DELETE", viewer.secret);
      assert.strictEqual(withoutRead.status, 403);
      assert.deepStrictEqual([...archives], [alice.id]);
      grants.current = [grant("read")];
      const unarchived = yield* call("DELETE", viewer.secret);
      assert.strictEqual(unarchived.status, 204);
      assert.strictEqual(unarchived.text, "");
      const again = yield* call("POST", local);
      assert.strictEqual(again.status, 403);
      grants.current = [];
      const refused = yield* call("POST", viewer.secret);
      assert.strictEqual(refused.status, 403);
      assert.isEmpty([...archives]);
    }).pipe(Effect.scoped),
  );
});

describe("a supervisor turn's credential", () => {
  it.effect("lists and calls only read operations, within the posting token's ceiling", () =>
    Effect.gen(function* () {
      const { request, router, services, token, tools } = yield* fixture();
      const poster = yield* token(
        [grant("read"), grant("operate")],
        Option.some([OperationId.make("operator.overview"), OperationId.make("operator.approve")]),
      );
      const secret = yield* services.authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithToken.make({ tokenId: poster.id }),
      );
      const toolkit = yield* memberOperatorToolkit(
        secret,
        tools,
        router,
        services.authentication,
        [],
      );
      assert.sameMembers(Object.keys(toolkit.toolkit.tools), ["overview"]);
      const approve = yield* request(secret)({
        method: "POST",
        url: "/api/runs/run-1/approve",
        body: Option.none(),
      });
      assert.strictEqual(approve.status, 403);
    }).pipe(Effect.scoped),
  );

  it.effect("is refused on every operation that needs more than read, even for an admin", () =>
    Effect.gen(function* () {
      const { request, router, services, tools } = yield* fixture();
      for (const scope of [alpha, InstanceScope.make()]) {
        const secret = yield* services.authentication.turnCredential(
          alice.id,
          scope,
          PostedWithSession.make({}),
        );
        const access = yield* services.authentication.authenticate(Redacted.value(secret));
        assert.deepStrictEqual(access.permissions, [
          PermissionGrant.make({ permission: "read", scope }),
        ]);
        const toolkit = yield* memberOperatorToolkit(
          secret,
          tools,
          router,
          services.authentication,
          [],
        );
        const listed = tools.filter(({ name }) => name in toolkit.toolkit.tools);
        assert.isNotEmpty(listed);
        assert.isTrue(
          listed.every(({ permission }) => permission === "read" || permission === "public"),
        );
        const writes = tools.filter(
          ({ permission }) => permission !== "read" && permission !== "public",
        );
        assert.isNotEmpty(writes);
        for (const tool of writes) {
          const response = yield* request(secret)({
            method: tool.method,
            url: tool.path.replaceAll(/\{[^}]+\}/gu, "x"),
            body: tool.hasBody ? Option.some({}) : Option.none(),
          });
          assert.strictEqual(response.status, 403, `${tool.method} ${tool.path}`);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reads only the project of a project conversation", () =>
    Effect.gen(function* () {
      const { request, services } = yield* fixture();
      const secret = yield* services.authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithSession.make({}),
      );
      const elsewhere = yield* request(secret)({
        method: "GET",
        url: "/api/projects/beta",
        body: Option.none(),
      });
      assert.strictEqual(elsewhere.status, 403);
    }).pipe(Effect.scoped),
  );

  it.effect("is refused on every conversation endpoint", () =>
    Effect.gen(function* () {
      const { archives, posts, reads, request, services } = yield* fixture();
      const secret = yield* services.authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithSession.make({}),
      );
      const endpoints = Object.values(OperatorApi.groups.conversation.endpoints);
      assert.isNotEmpty(endpoints);
      for (const endpoint of endpoints) {
        const url = endpoint.path
          .replace(":conversation", "c-1")
          .replace(":attachment", "c96f9856-8992-4625-9605-b51f7649aef9")
          .replace(":turn", "t-1")
          .replace(":request", "r-1")
          .replace(":grant", "g-1");
        const response = yield* request(secret)({
          method:
            endpoint.method === "POST" || endpoint.method === "DELETE" ? endpoint.method : "GET",
          url,
          body:
            endpoint.method === "POST"
              ? Option.some(
                  url === "/api/conversations"
                    ? { scope: { _tag: "Project", project: "alpha" }, message }
                    : url.endsWith("/attachments")
                      ? { name: "test.png", mediaType: "image/png", data: "AP8=" }
                      : url.endsWith("/read")
                        ? { through: 1 }
                        : url.endsWith("/answer")
                          ? { answer: "once" }
                          : message,
                )
              : Option.none(),
        });
        assert.strictEqual(response.status, 403, `${endpoint.method} ${url}`);
      }
      assert.isEmpty(posts);
      assert.isEmpty(reads);
      assert.isEmpty([...archives]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops working for a running turn once the posting token is revoked", () =>
    Effect.gen(function* () {
      const { request, services, token } = yield* fixture();
      const poster = yield* token([grant("read"), grant("operate")]);
      const secret = yield* services.authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithToken.make({ tokenId: poster.id }),
      );
      const before = yield* services.authentication.authenticate(Redacted.value(secret));
      assert.deepStrictEqual(before.permissions, [grant("read")]);
      yield* token([grant("read"), grant("operate")]);
      yield* services.store.revoke(alice.id, poster.id);
      const refused = yield* services.authentication
        .authenticate(Redacted.value(secret))
        .pipe(Effect.flip);
      assert.strictEqual(refused.code, "auth.posting_credential_revoked");
      const call = yield* request(secret)({
        method: "GET",
        url: "/api/overview",
        body: Option.none(),
      });
      assert.strictEqual(call.status, 403);
    }).pipe(Effect.scoped),
  );

  it.effect("follows the member's current grants for a running turn", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read"), grant("operate")] };
      const { services } = yield* fixture(grants);
      const secret = yield* services.authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithSession.make({}),
      );
      const before = yield* services.authentication.authenticate(Redacted.value(secret));
      assert.deepStrictEqual(before.permissions, [grant("read")]);
      grants.current = [];
      const after = yield* services.authentication.authenticate(Redacted.value(secret));
      assert.deepStrictEqual(after.permissions, []);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a queued turn whose token was revoked, and reports reduced grants", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read"), grant("operate")] };
      const { services, token, turnAccess: openTurnAccess } = yield* fixture(grants);
      const turnAccess = yield* openTurnAccess;
      const poster = yield* token([grant("read"), grant("operate")]);
      // Another live token of the member doesn't keep a revoked one's turns going.
      yield* token([grant("read"), grant("operate")]);
      yield* services.store.revoke(alice.id, poster.id);
      const revoked = yield* turnAccess
        .open(aliceMember, PostedWithToken.make({ tokenId: poster.id }), alpha, {
          outcomes: [],
          call: () => Effect.die("The turn makes no call"),
        })
        .pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(
        revoked.message,
        "The token that posted this message was revoked or expired.",
      );
      grants.current = [grant("read")];
      const reduced = yield* services.authentication.postingAccess(
        alice.id,
        PostedWithSession.make({}),
      );
      assert.deepStrictEqual(reduced.permissions, [grant("read")]);
    }).pipe(Effect.scoped),
  );

  const seat = SupervisorSeat.make({
    host: LocalProcess.make({}),
    worker: WorkerName.make("orchestrator"),
    cwd: WorkingDirectory.make("/conversation"),
    environment: {},
    credential: "host-login",
    restored: false,
  });
  const turn = SupervisorTurn.make({
    session: AgentSessionId.make("c-1"),
    brain: BrainSpec.make({
      harness: Harness.make("claude"),
      model: ModelId.make("opus"),
      options: { effort: Effort.make("medium") },
    }),
    seat,
    saved: Option.none(),
    usage: Option.none(),
    message: "What needs me?",
  });
  const answer: SupervisorAnswer = {
    message: "Nothing needs you.",
    saved: HarnessSession.make({ id: HarnessSessionId.make("saved"), cwd: "/conversation" }),
    usage: Option.none(),
  };

  /** The stored outcome of an earlier call, which the turn's `readPermissionResult` serves. */
  const outcome = settle(
    allow(
      requested({
        id: PermissionRequestId.make("r-1"),
        conversation: conversation.id,
        audience: alpha,
        turn: TurnId.make("t-0"),
        toolCall: Option.none(),
        call: OperationCall.make({
          operation: OperationName.make("approve"),
          summary: "Approve a run",
          target: CallTarget.make("run-1"),
          scope: alpha,
          permission: "operate",
          arguments: { runId: "run-1" },
        }),
        requestedAt: at,
      }),
      AllowedOnce.make({ by: aliceMember, at }),
    ),
    at,
    { _tag: "Succeeded", result: "Approved." },
  );

  /**
   * Runs a turn that `credential` posted. Its session does `work`, which gets the turn's tools,
   * and then answers, after `answersAfter` if set. Returns the turn's fiber and whether something
   * stopped the session.
   */
  const runningTurn = Effect.fn(function* (
    access: TurnAccess["Service"],
    credential: PostingCredential,
    work: (tools: HostToolSet) => Effect.Effect<unknown>,
    answersAfter?: Duration.Input,
  ) {
    const stopped = yield* Ref.make(false);
    const run: RunSupervisorTurn = (_turn, tools) =>
      Effect.gen(function* () {
        yield* work(Effect.isEffect(tools) ? yield* hostToolSet(tools) : tools);
        if (answersAfter !== undefined) yield* Effect.sleep(answersAfter);
        return answer;
      }).pipe(Effect.onInterrupt(() => Ref.set(stopped, true)));
    const member = yield* access.open(aliceMember, credential, alpha, {
      outcomes: [outcome],
      call: () => Effect.die("The turn makes no gated call"),
    });
    const fiber = yield* member
      .run(run, turn, () => Effect.void)
      .pipe(Effect.provide(Layer.mock(Harnesses)({ catalog })), Effect.forkScoped);
    return { fiber, stopped: Ref.get(stopped) };
  });
  const callTool = ({ tools }: HostToolSet, name: string, input: Schema.Json) =>
    Effect.suspend(() => {
      const tool = tools.find((candidate) => candidate.name === name);
      return tool === undefined
        ? Effect.die(new Error(`The turn has no ${name} tool`))
        : tool.call(input, Option.none());
    });
  const tokenRefused = "The token that posted this message was revoked or expired.";
  const memberRemoved = "The member who posted this message was removed.";

  const calls: ReadonlyArray<readonly [kind: string, tool: string, input: Schema.Json]> = [
    ["read", "overview", {}],
    ["gated", "approve", { runId: "run-1" }],
    ["stored-result", "readPermissionResult", { request: "r-1" }],
    ["malformed gated", "approve", {}],
    ["malformed stored-result", "readPermissionResult", {}],
  ];
  for (const [kind, tool, input] of calls)
    it.effect(`stops a session at its ${kind} call once the posting token is revoked`, () =>
      Effect.gen(function* () {
        const { services, token, turnAccess } = yield* fixture();
        const access = yield* turnAccess;
        const poster = yield* token([grant("read"), grant("operate")]);
        const served: Array<HostToolResult> = [];
        // The session answers as soon as the call returns.
        const { fiber, stopped } = yield* runningTurn(
          access,
          PostedWithToken.make({ tokenId: poster.id }),
          (tools) =>
            services.store.revoke(alice.id, poster.id).pipe(
              Effect.orDie,
              Effect.andThen(callTool(tools, tool, input)),
              Effect.tap((result) => Effect.sync(() => served.push(result))),
            ),
        );
        const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
        assert.strictEqual(failed.message, tokenRefused);
        const wasStopped = yield* stopped;
        assert.isTrue(wasStopped);
        assert.isEmpty(served);
      }).pipe(Effect.scoped),
    );

  it.effect("returns the refusal, not a stored result, to a call that outlives its session", () =>
    Effect.gen(function* () {
      const { services, token, turnAccess } = yield* fixture();
      const access = yield* turnAccess;
      const poster = yield* token([grant("read"), grant("operate")]);
      const scope = yield* Effect.scope;
      const returned = yield* Deferred.make<HostToolResult>();
      // A harness runs each call on a fiber of its own, which the session's stop doesn't end at
      // once.
      const { fiber } = yield* runningTurn(
        access,
        PostedWithToken.make({ tokenId: poster.id }),
        (tools) =>
          services.store
            .revoke(alice.id, poster.id)
            .pipe(
              Effect.orDie,
              Effect.andThen(
                callTool(tools, "readPermissionResult", { request: "r-1" }).pipe(
                  Deferred.into(returned),
                  Effect.forkIn(scope),
                ),
              ),
              Effect.andThen(Deferred.await(returned)),
            ),
      );
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, tokenRefused);
      const result = yield* Deferred.await(returned);
      assert.deepStrictEqual(result, { isError: true, text: tokenRefused });
    }).pipe(Effect.scoped),
  );

  it.effect("stops a session whose token is revoked between a call's check and its request", () =>
    Effect.gen(function* () {
      let revokeAfterLookup = false;
      const { token, turnAccess } = yield* fixture(undefined, (store) => ({
        ...store,
        tokens: (member) =>
          store.tokens(member).pipe(
            Effect.tap((found) => {
              if (!revokeAfterLookup) return Effect.void;
              revokeAfterLookup = false;
              return Effect.forEach(found, ({ id }) => store.revoke(member, id));
            }),
          ),
      }));
      const access = yield* turnAccess;
      const poster = yield* token([grant("read"), grant("operate")]);
      const { fiber, stopped } = yield* runningTurn(
        access,
        PostedWithToken.make({ tokenId: poster.id }),
        (tools) => {
          revokeAfterLookup = true;
          return callTool(tools, "overview", {});
        },
      );
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, tokenRefused);
      const wasStopped = yield* stopped;
      assert.isTrue(wasStopped);
    }).pipe(Effect.scoped),
  );

  it.effect("returns no answer when the token is revoked after the session's last check", () =>
    Effect.gen(function* () {
      const { services, token, turnAccess } = yield* fixture();
      const access = yield* turnAccess;
      const poster = yield* token([grant("read"), grant("operate")]);
      const { fiber } = yield* runningTurn(
        access,
        PostedWithToken.make({ tokenId: poster.id }),
        () => services.store.revoke(alice.id, poster.id).pipe(Effect.orDie),
      );
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, tokenRefused);
    }).pipe(Effect.scoped),
  );

  it.effect("stops a session that calls no tool 30 seconds in, once its token expired", () =>
    Effect.gen(function* () {
      const { token, turnAccess } = yield* fixture();
      const access = yield* turnAccess;
      const now = yield* Clock.currentTimeMillis;
      const poster = yield* token([grant("read")], Option.none(), Option.some(now + 15_000));
      const { fiber, stopped } = yield* runningTurn(
        access,
        PostedWithToken.make({ tokenId: poster.id }),
        () => Effect.void,
        "5 minutes",
      );
      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const wasStopped = yield* stopped;
      assert.isTrue(wasStopped);
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, tokenRefused);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses single calls while the member's grants shrink, until the member goes", () =>
    Effect.gen(function* () {
      const grants: MemberGrants = { current: [grant("read"), grant("operate")] };
      const { services, turnAccess } = yield* fixture(grants);
      const access = yield* turnAccess;
      const served: Array<HostToolResult> = [];
      const { fiber, stopped } = yield* runningTurn(
        access,
        PostedWithSession.make({}),
        (tools) => {
          grants.current = [];
          return callTool(tools, "overview", {}).pipe(
            Effect.tap((result) => Effect.sync(() => served.push(result))),
          );
        },
        "5 minutes",
      );
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(
        served.map(({ isError }) => isError),
        [true],
      );
      assert.isUndefined(fiber.pollUnsafe());
      yield* services.store.release(alice.id);
      yield* TestClock.adjust("30 seconds");
      const wasStopped = yield* stopped;
      assert.isTrue(wasStopped);
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, memberRemoved);
    }).pipe(Effect.scoped),
  );

  it.effect("outlasts a member store that can't answer, and stops at the next refusal", () =>
    Effect.gen(function* () {
      let failing = false;
      const { services, turnAccess } = yield* fixture(undefined, (store) => ({
        ...store,
        members: Effect.suspend(() =>
          failing
            ? Effect.fail(apiError(StoreFailed, { store: "member", operation: "read members" }))
            : store.members,
        ),
      }));
      const access = yield* turnAccess;
      const { fiber, stopped } = yield* runningTurn(
        access,
        PostedWithSession.make({}),
        () =>
          Effect.sync(() => {
            failing = true;
          }),
        "5 minutes",
      );
      yield* TestClock.adjust("30 seconds");
      failing = false;
      yield* services.store.release(alice.id);
      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const wasStopped = yield* stopped;
      assert.isTrue(wasStopped);
      const failed = yield* Fiber.join(fiber).pipe(Effect.flip);
      assert.strictEqual(failed.message, memberRemoved);
    }).pipe(Effect.scoped),
  );

  it.effect("ends with its scope", () =>
    Effect.gen(function* () {
      const { services } = yield* fixture();
      const secret = yield* Effect.scoped(
        services.authentication
          .turnCredential(alice.id, alpha, PostedWithSession.make({}))
          .pipe(Effect.map(Redacted.value)),
      );
      const refused = yield* services.authentication.authenticate(secret).pipe(Effect.flip);
      assert.strictEqual(refused.code, "auth.unauthenticated");
    }).pipe(Effect.scoped),
  );
});
