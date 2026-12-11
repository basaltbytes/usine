import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { MessageCode } from "@usine/core/message";
import { OperationName, PluginName } from "@usine/core/plugin";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import { Clock, Effect, Layer, Logger, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { secretHash } from "../../src/auth/crypto.ts";
import { InstanceToken, OperationId, TokenId, TokenName } from "../../src/auth/model.ts";
import { alice, authFixture } from "./fixture.ts";
import { cookie, linkToken, request } from "./requests.ts";

type TokenBody = {
  readonly name?: string;
  readonly scopes: ReadonlyArray<{
    readonly permission: string;
    readonly scope: { readonly _tag: string };
  }>;
  readonly operations?: ReadonlyArray<string> | null;
  readonly pluginOperations?: ReadonlyArray<string>;
  readonly expiresAt?: number;
};
const adminScopes = [{ permission: "admin", scope: { _tag: "Instance" } }];
const ListedTokens = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    kind: Schema.String,
    operations: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    unknownOperations: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    expiresAt: Schema.NullOr(Schema.Finite),
  }),
);
const IssuedSecret = Schema.Struct({ token: Schema.String });
// Signs alice in with a one-time link and returns her cookie headers and a CSRF-bound JSON writer.
const signInWithLink = Effect.fn("test.signInWithLink")(function* (
  services: Effect.Success<ReturnType<typeof authFixture>>,
  app: { readonly handler: (request: Request) => Promise<Response> },
) {
  const currentLink = yield* services.authentication.link;
  const signedIn = yield* Effect.promise(() =>
    request(app, "/api/auth/link/consume", "POST", { token: linkToken(currentLink) }),
  );
  const headers = { cookie: cookie(signedIn) };
  const session = yield* Effect.promise(() =>
    request(app, "/api/auth/session", "GET", undefined, headers).then((response) =>
      response.json(),
    ),
  );
  const { csrf } = yield* Schema.decodeUnknownEffect(Schema.Struct({ csrf: Schema.String }))(
    session,
  );
  const write = (
    path: string,
    method: string,
    body: TokenBody,
    credential: Readonly<Record<string, string>> = headers,
  ) =>
    Effect.promise(() =>
      app.handler(
        new Request(`https://usine.example${path}`, {
          method,
          headers: { "content-type": "application/json", "x-usine-csrf": csrf, ...credential },
          body: jsonKey(body),
        }),
      ),
    );
  return { headers, write };
});

it.live("creates, lists, and edits a device token's operation ceiling and expiry", () =>
  Effect.gen(function* () {
    const services = yield* authFixture();
    const { routes } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const { headers, write } = yield* signInWithLink(services, app);
    const scopes = adminScopes;
    const unknown = yield* write("/api/tokens", "POST", {
      name: "Bad",
      scopes,
      operations: ["operator.nothing"],
    });
    assert.equal(unknown.status, 400);
    const expiresAt = (yield* Clock.currentTimeMillis) + 3_600_000;
    const created = yield* write("/api/tokens", "POST", {
      name: "Approver",
      scopes,
      operations: ["operator.approve"],
      expiresAt,
    }).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
    const { token } = yield* Schema.decodeUnknownEffect(IssuedSecret)(created);
    const bearer = { authorization: `Bearer ${token}` };
    const deviceSession = yield* Effect.promise(() =>
      request(app, "/api/auth/session", "GET", undefined, bearer).then((response) =>
        response.json(),
      ),
    );
    const { operations } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ operations: Schema.Array(Schema.String) }),
    )(deviceSession);
    assert.deepEqual(operations, ["operator.approve"]);
    const refused = yield* Effect.promise(() =>
      request(app, "/api/members", "GET", undefined, bearer),
    );
    assert.equal(refused.status, 403);
    const refusal = yield* Effect.promise(() => refused.json());
    assert.deepEqual(refusal, {
      code: "access.denied",
      data: {
        reason: "token_ceiling",
        permission: "admin",
        operation: "authentication.members",
        scope: "instance",
        project: "",
      },
      message: "This token can't call authentication.members.",
    });
    const listed = yield* Effect.promise(() =>
      request(app, "/api/tokens", "GET", undefined, headers).then((response) => response.json()),
    );
    const tokens = yield* Schema.decodeUnknownEffect(ListedTokens)(listed);
    const device = tokens.find(({ kind }) => kind === "device");
    assert.deepEqual(device?.operations, ["operator.approve"]);
    assert.equal(device?.expiresAt, expiresAt);
    const id = encodeURIComponent(device?.id ?? "");
    assert.equal((yield* write(`/api/tokens/${id}/scopes`, "PUT", { scopes })).status, 200);
    const kept = yield* services.authentication.authenticate(token);
    assert.deepEqual(Option.getOrNull(kept.operations)?.map(String), ["operator.approve"]);
    assert.equal(
      (yield* write(`/api/tokens/${id}/scopes`, "PUT", { scopes, operations: null })).status,
      200,
    );
    const removed = yield* services.authentication.authenticate(token);
    assert.isTrue(Option.isNone(removed.operations));
    assert.equal(
      (yield* Effect.promise(() => request(app, "/api/members", "GET", undefined, bearer))).status,
      200,
    );
  }).pipe(Effect.scoped),
);

it.live(
  "keeps a device token's plugin operations when a scope edit omits them, and replaces them",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture();
      const recheck = OperationName.make("tool.recheck");
      const declared = Layer.mock(PluginOperations)({
        loaded: [
          {
            plugin: PluginName.make("tool"),
            label: "Check again",
            descriptor: {
              name: recheck,
              label: MessageCode.make("tool.recheck_label"),
              parameters: Schema.Struct({}),
              permission: "operate",
              scope: "repository",
              confirm: false,
            },
          },
        ],
      });
      const { routes } = authenticatedRoutes(services);
      const app = HttpRouter.toWebHandler(routes.pipe(HttpRouter.provideRequest(declared)), {
        disableLogger: true,
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const { write } = yield* signInWithLink(services, app);
      const scopes = adminScopes;
      const created = yield* write("/api/tokens", "POST", {
        name: "Checker",
        scopes,
        pluginOperations: [recheck],
      });
      assert.equal(created.status, 200);
      const listed = () =>
        Effect.map(
          services.store.tokens(alice.id),
          (tokens) => tokens.find(({ name }) => name === "Checker")?.pluginOperations,
        );
      const issued = yield* listed();
      assert.deepEqual(issued, [recheck]);
      const tokens = yield* services.store.tokens(alice.id);
      const id = encodeURIComponent(tokens.find(({ name }) => name === "Checker")?.id ?? "");
      // Returns the status of the edit and the token's plugin operations after it.
      const edit = (body: TokenBody) =>
        write(`/api/tokens/${id}/scopes`, "PUT", body).pipe(
          Effect.flatMap(({ status }) =>
            Effect.map(listed(), (pluginOperations) => ({ status, pluginOperations })),
          ),
        );
      const kept = yield* edit({ scopes });
      assert.deepEqual(kept, { status: 200, pluginOperations: [recheck] }, "an edit without them");
      const emptied = yield* edit({ scopes, pluginOperations: [] });
      assert.deepEqual(emptied, { status: 200, pluginOperations: [] }, "an empty list");
      const replaced = yield* edit({ scopes, pluginOperations: [recheck] });
      assert.deepEqual(replaced, { status: 200, pluginOperations: [recheck] }, "a full list");
    }).pipe(Effect.scoped),
);

it.live("warns once about a stored ceiling's unknown operation IDs and lists them", () =>
  Effect.gen(function* () {
    const warnings: Array<{ readonly message: unknown; readonly fields: unknown }> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      const [text, fields] = Array.isArray(message) ? message : [message];
      if (logLevel === "Warn") warnings.push({ message: text, fields });
    });
    const services = yield* authFixture();
    const { routes } = authenticatedRoutes(services);
    const logged = HttpRouter.middleware(
      (handler) => Effect.provide(handler, Logger.layer([logger])),
      { global: true },
    );
    const app = HttpRouter.toWebHandler(Layer.merge(routes, logged), { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const { headers } = yield* signInWithLink(services, app);
    const now = yield* Clock.currentTimeMillis;
    const issue = (id: string, operations: ReadonlyArray<string>) =>
      services.store.issue(
        InstanceToken.make({
          id: TokenId.make(id),
          memberId: alice.id,
          name: TokenName.make(id),
          hash: secretHash(`${id}-secret`),
          kind: "device",
          createdAt: now,
          lastUsedAt: now,
          expiresAt: now + 3_600_000,
          operations: Option.some(operations.map((operation) => OperationId.make(operation))),
        }),
      );
    // A release renamed `operator.renamed` and removed `operator.removed` after the ceilings
    // were stored. Both stale tokens belong to alice, so each warns only if the log is per token.
    yield* issue("stale", ["operator.detail", "operator.renamed"]);
    yield* issue("removed", ["operator.removed"]);
    // A ceiling whose operations all exist gives no warning and no `unknownOperations`.
    yield* issue("current", ["operator.detail"]);
    for (const id of ["stale", "stale", "removed", "removed", "current"])
      assert.equal(
        (yield* Effect.promise(() =>
          request(app, "/api/auth/session", "GET", undefined, {
            authorization: `Bearer ${id}-secret`,
          }),
        )).status,
        200,
      );
    assert.deepEqual(warnings, [
      {
        message: "Token operation ceiling names operations that don't exist",
        fields: { tokenId: "stale", unknown: "operator.renamed" },
      },
      {
        message: "Token operation ceiling names operations that don't exist",
        fields: { tokenId: "removed", unknown: "operator.removed" },
      },
    ]);
    const listed = yield* Effect.promise(() =>
      request(app, "/api/tokens", "GET", undefined, headers).then((response) => response.json()),
    );
    const tokens = yield* Schema.decodeUnknownEffect(ListedTokens)(listed);
    const stale = tokens.find(({ id }) => id === "stale");
    assert.deepEqual(stale?.operations, ["operator.detail", "operator.renamed"]);
    assert.deepEqual(stale?.unknownOperations, ["operator.renamed"]);
    assert.isUndefined(tokens.find(({ kind }) => kind === "session")?.unknownOperations);
    const current = tokens.find(({ id }) => id === "current");
    assert.deepEqual(current?.operations, ["operator.detail"]);
    assert.notProperty(current, "unknownOperations");
  }).pipe(Effect.scoped),
);

it.live("keeps a ceiling-restricted token from widening any ceiling", () =>
  Effect.gen(function* () {
    const services = yield* authFixture();
    const { routes } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const { write } = yield* signInWithLink(services, app);
    const ceiling = [
      "authentication.setScopes",
      "authentication.createToken",
      "authentication.tokens",
      "operator.overview",
    ];
    const created = yield* write("/api/tokens", "POST", {
      name: "Narrow",
      scopes: adminScopes,
      operations: ceiling,
    }).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
    const { token } = yield* Schema.decodeUnknownEffect(IssuedSecret)(created);
    const bearer = { authorization: `Bearer ${token}` };
    const listed = yield* Effect.promise(() =>
      request(app, "/api/tokens", "GET", undefined, bearer).then((response) => response.json()),
    );
    const own = (yield* Schema.decodeUnknownEffect(ListedTokens)(listed)).find(
      ({ kind }) => kind === "device",
    );
    assert.deepEqual(own?.operations, ceiling);
    assert.isNull(own?.expiresAt);
    const scopesPath = `/api/tokens/${encodeURIComponent(own?.id ?? "")}/scopes`;
    const wider = ["operator.overview", "operator.approve"];
    const statuses = yield* Effect.all({
      remove: write(scopesPath, "PUT", { scopes: adminScopes, operations: null }, bearer),
      replace: write(scopesPath, "PUT", { scopes: adminScopes, operations: wider }, bearer),
      create: write(
        "/api/tokens",
        "POST",
        { name: "Wider", scopes: adminScopes, operations: wider },
        bearer,
      ),
      unknown: write(
        scopesPath,
        "PUT",
        { scopes: adminScopes, operations: ["operator.nothing"] },
        bearer,
      ),
    }).pipe(
      Effect.map((responses) =>
        Object.fromEntries(Object.entries(responses).map(([key, value]) => [key, value.status])),
      ),
    );
    assert.deepEqual(statuses, { remove: 403, replace: 403, create: 403, unknown: 400 });
    const unchanged = yield* services.authentication.authenticate(token);
    assert.deepEqual(Option.getOrNull(unchanged.operations)?.map(String), ceiling);
    assert.equal(
      (yield* write(
        scopesPath,
        "PUT",
        { scopes: adminScopes, operations: ["operator.overview"] },
        bearer,
      )).status,
      200,
    );
    const narrowed = yield* services.authentication.authenticate(token);
    assert.deepEqual(Option.getOrNull(narrowed.operations)?.map(String), ["operator.overview"]);
  }).pipe(Effect.scoped),
);

it.live("lets a token with any ceiling sign itself out", () =>
  Effect.gen(function* () {
    const services = yield* authFixture();
    const { routes } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const { write } = yield* signInWithLink(services, app);
    const created = yield* write("/api/tokens", "POST", {
      name: "Approver",
      scopes: adminScopes,
      operations: ["operator.approve"],
    }).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())));
    const { token } = yield* Schema.decodeUnknownEffect(IssuedSecret)(created);
    const bearer = { authorization: `Bearer ${token}` };
    const signedOut = yield* Effect.promise(() =>
      request(app, "/api/auth/sign-out", "POST", {}, bearer),
    );
    assert.equal(signedOut.status, 200);
    assert.equal(
      (yield* Effect.promise(() => request(app, "/api/auth/session", "GET", undefined, bearer)))
        .status,
      401,
    );
  }).pipe(Effect.scoped),
);
