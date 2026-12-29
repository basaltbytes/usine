import { testViewer } from "../support/viewer.ts";
import { assert, describe, it } from "@effect/vitest";
import { PermissionGrant, ProjectScope, type PermissionGrant as Grant } from "@usine/core/access";
import { ActingMember } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import type { RunId } from "@usine/core/run";
import { operatorPermissions } from "@usine/api/permissions";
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
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { OperationId, TokenName } from "../../src/auth/model.ts";
import { ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import { apiRoutes } from "../../src/http.ts";
import { apiCatalogs } from "../streams.ts";
import { routedOperatorCall } from "../../src/mcp/http.ts";
import { loadOperatorTools, PublishedApi } from "../../src/mcp/tools.ts";
import { operatorOpenApi } from "@usine/api/openapi";
import { memberOperatorToolkit, operatorToolkit } from "../../src/supervisor/toolkit.ts";
import { ConversationId, PostedWithSession, TurnId } from "@usine/core/conversation";
import { type OperationCall, PermissionRequestId, requested } from "@usine/core/permission-request";
import type { ProjectionRevision } from "@usine/engine/run-reader";
import type { ItemLabelMutation } from "@usine/github/item-writer";
import { fixedInstanceLayer } from "../../../../packages/orchestrator/test/support/current-instance.ts";
import {
  type RecordedApproval,
  projectLoopsInstance,
  testLayer,
} from "../../../../packages/orchestrator/test/support/operator.ts";
import { turnToolkit } from "../../src/supervisor/turns.ts";
import { alice, authFixture } from "../auth/fixture.ts";

const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
const grant = (permission: "read" | "operate") =>
  PermissionGrant.make({ permission, scope: alpha });

/** The operator tools that a member with `permissions` may call. */
const permitted = (permissions: ReadonlyArray<"public" | "read" | "operate">) =>
  Object.entries(operatorPermissions)
    .filter(
      ([name, permission]) =>
        name !== "changes" && permissions.some((allowed) => allowed === permission),
    )
    .map(([name]) => name);

const fixture = Effect.gen(function* () {
  const approvals: Array<{ readonly runId: RunId; readonly actor: Option.Option<string> }> = [];
  const services = yield* authFixture();
  const current = yield* services.authentication.link;
  const link = new URL(current);
  const browser = yield* services.authentication.consumeLink(
    new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
    Option.none(),
  );
  const session = Redacted.value(browser.secret);
  const token = Effect.fn(function* (
    scopes: ReadonlyArray<Grant>,
    operations: Option.Option<ReadonlyArray<OperationId>> = Option.none(),
  ) {
    const issued = yield* services.authentication.createToken(session, {
      name: TokenName.make("Supervisor"),
      scopes,
      operations,
      expiresAt: Option.none(),
    });
    return issued.secret;
  });
  const operator = Layer.mock(Operator)({
    viewer: testViewer(),
    approve: (runId) =>
      Effect.map(ActingMember, (actor) => {
        approvals.push({ runId, actor });
      }),
  });
  const authenticated = authenticatedRoutes(services);
  const routes = Layer.mergeAll(
    apiRoutes.pipe(Layer.provide(apiCatalogs), Layer.provide(authenticated.guard.layer)),
    authenticated.routes,
  ).pipe(HttpRouter.provideRequest(operator));
  const context = yield* Layer.build(Layer.provideMerge(routes, HttpRouter.layer));
  const router = Context.get(context, HttpRouter.HttpRouter);
  const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
  const tools = yield* loadOperatorTools(document);
  return { approvals, document, router, services, token, tools };
});

/**
 * Calls `name` on `toolkit` with its handlers, as a harness does for the model, and returns
 * whether the call failed, and the text that the model reads.
 */
const call = (toolkit: ReturnType<typeof operatorToolkit>, name: string, params: Schema.Json) =>
  Effect.gen(function* () {
    const built = yield* toolkit.toolkit;
    const last = yield* built
      .handle(name, params)
      .pipe(Stream.unwrap, Stream.runLast, Effect.result);
    if (Result.isFailure(last)) return { isFailure: true, text: String(last.failure) };
    assert(Option.isSome(last.success), `${name} returned a result`);
    return { isFailure: false, text: String(last.success.value.result) };
  }).pipe(Effect.provide(toolkit.handlers));

describe("the supervisor's operator toolkit", () => {
  it.effect("checks board moves and issue destinations before storing a request", () =>
    Effect.gen(function* () {
      const { document, router, services, tools } = yield* fixture;
      const { authentication } = services;
      const secret = yield* authentication.turnCredential(
        alice.id,
        alpha,
        PostedWithSession.make({}),
      );
      const writes = yield* Ref.make<ItemLabelMutation | null>(null);
      const approvals = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.none<ProjectionRevision>());
      const instance = yield* projectLoopsInstance;
      const operator = testLayer(approvals, writes, reads, revision).pipe(
        Layer.provide(fixedInstanceLayer(instance)),
      );
      const context = yield* Layer.build(
        Layer.merge(operator, Layer.mock(ConfigurationEditor)({})),
      );
      const stored: Array<OperationCall> = [];
      const toolkit = yield* turnToolkit(
        {
          authentication,
          document,
          router,
          tools,
          plugins: Option.none(),
          operator: Context.get(context, Operator),
          editor: Context.get(context, ConfigurationEditor),
        },
        secret,
        Option.none(),
        {
          outcomes: [],
          call: (operation, toolCall) =>
            Effect.sync(() => {
              stored.push(operation);
              return requested({
                id: PermissionRequestId.make("r-1"),
                conversation: ConversationId.make("c-1"),
                audience: alpha,
                turn: TurnId.make("t-1"),
                toolCall,
                call: operation,
                requestedAt: DateTime.makeUnsafe(0),
              });
            }),
        },
        Option.none(),
        Effect.void,
      );
      const move = (item: number, toLane: string) =>
        call(toolkit, "moveBoardItem", {
          owner: "basaltbytes",
          repository: "usine",
          item,
          body: { toLane },
        });
      const missing = yield* move(404, "In review");
      assert.isTrue(missing.isFailure);
      assert.include(missing.text, "basaltbytes/usine#404");
      const unknown = yield* move(31, "Nowhere");
      assert.isTrue(unknown.isFailure);
      assert.include(unknown.text, "authored:In review");
      const readOnly = yield* move(31, "fallback:unmapped");
      assert.isTrue(readOnly.isFailure);
      assert.include(readOnly.text, "read-only");
      assert.include(readOnly.text, "authored:In review");
      assert.isEmpty(stored);
      const valid = yield* move(31, "In review");
      assert.isFalse(valid.isFailure);
      assert.include(valid.text, "stored permission request");
      assert.deepStrictEqual(
        stored.map(({ arguments: args }) => args.body),
        [{ toLane: "authored:In review" }],
      );
      const projectMove = yield* call(toolkit, "moveProjectItem", {
        project: "alpha",
        item: 31,
        body: { repository: "basaltbytes/usine", toLane: "In review" },
      });
      assert.isFalse(projectMove.isFailure);
      assert.deepStrictEqual(stored[1]?.arguments.body, {
        repository: "basaltbytes/usine",
        toLane: "authored:In review",
      });
      const draft = {
        repository: "basaltbytes/usine",
        title: "Backups",
        body: "First line\nSecond line",
      };
      const create = (project: string, toLane: string) =>
        call(toolkit, "createIssue", { project, body: { ...draft, toLane } });
      const outside = yield* create("beta", "In review");
      assert.isTrue(outside.isFailure);
      const invalid = yield* create("alpha", "Missing");
      assert.isTrue(invalid.isFailure);
      assert.include(invalid.text, "authored:In review");
      const unmapped = yield* create("alpha", "Unmapped");
      assert.isTrue(unmapped.isFailure);
      assert.include(unmapped.text, "read-only");
      assert.lengthOf(stored, 2);
      const issue = yield* create("alpha", "In review");
      assert.isFalse(issue.isFailure, issue.text);
      assert.lengthOf(stored, 3);
      assert.deepStrictEqual(stored[2]?.arguments, {
        project: "alpha",
        body: { ...draft, toLane: "authored:In review" },
      });
      const mutation = yield* Ref.get(writes);
      assert.isNull(mutation);
    }).pipe(Effect.scoped),
  );

  it.effect("lists only the operator tools that the member's token permits", () =>
    Effect.gen(function* () {
      const { router, services, token, tools } = yield* fixture;
      const readerToken = yield* token([grant("read")]);
      const reader = yield* memberOperatorToolkit(
        readerToken,
        tools,
        router,
        services.authentication,
        [],
      );
      assert.sameMembers(Object.keys(reader.toolkit.tools), permitted(["public", "read"]));
      assert.notProperty(reader.toolkit.tools, "approve");
      const operatorToken = yield* token([grant("read"), grant("operate")]);
      const operator = yield* memberOperatorToolkit(
        operatorToken,
        tools,
        router,
        services.authentication,
        [],
      );
      assert.sameMembers(
        Object.keys(operator.toolkit.tools),
        permitted(["public", "read", "operate"]),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("lists only the operator tools within the token's operation ceiling", () =>
    Effect.gen(function* () {
      const { approvals, router, services, token, tools } = yield* fixture;
      const grants = [grant("read"), grant("operate")];
      const overviewToken = yield* token(
        grants,
        Option.some([OperationId.make("operator.overview")]),
      );
      const overview = yield* memberOperatorToolkit(
        overviewToken,
        tools,
        router,
        services.authentication,
        [],
      );
      assert.sameMembers(Object.keys(overview.toolkit.tools), ["overview"]);
      const noneToken = yield* token(grants, Option.some([]));
      const none = yield* memberOperatorToolkit(
        noneToken,
        tools,
        router,
        services.authentication,
        [],
      );
      assert.isEmpty(Object.keys(none.toolkit.tools));

      // The ceiling still binds a toolkit that lists every operator tool.
      const unfiltered = operatorToolkit(
        tools,
        routedOperatorCall(router, { authorization: `Bearer ${Redacted.value(overviewToken)}` }),
      );
      const refused = yield* call(unfiltered, "approve", { runId: "run-3" });
      assert.isTrue(refused.isFailure);
      assert.match(refused.text, /^HTTP 403 access\.denied: /u);
      assert.isEmpty(approvals, "the ceiling token approved nothing");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "acts with the member's token and refuses a write that a read-only token can't make",
    () =>
      Effect.gen(function* () {
        const { approvals, router, services, token, tools } = yield* fixture;
        const operatorToken = yield* token([grant("read"), grant("operate")]);
        const operator = yield* memberOperatorToolkit(
          operatorToken,
          tools,
          router,
          services.authentication,
          [],
        );
        const approved = yield* call(operator, "approve", { runId: "run-1" });
        assert.deepStrictEqual(approved, { isFailure: false, text: '{"ok":true}' });
        assert.deepStrictEqual(approvals, [{ runId: "run-1", actor: Option.some("alice") }]);

        // Even a toolkit that lists every operator tool acts with the read-only token, so the
        // route policy refuses the write and the model reads the refusal as an error result.
        const readerToken = yield* token([grant("read")]);
        const unfiltered = operatorToolkit(
          tools,
          routedOperatorCall(router, { authorization: `Bearer ${Redacted.value(readerToken)}` }),
        );
        const refused = yield* call(unfiltered, "approve", { runId: "run-2" });
        assert.isTrue(refused.isFailure);
        assert.match(refused.text, /^HTTP 403 access\.denied: /u);
        assert.lengthOf(approvals, 1, "the read-only token approved nothing");

        const invalid = yield* call(operator, "approve", {});
        assert.deepStrictEqual(invalid, { isFailure: true, text: "Pass runId as a string." });
      }).pipe(Effect.scoped),
  );
});
