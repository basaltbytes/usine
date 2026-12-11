import { jsonKey } from "@usine/core/json-key";
import { MemberAccess } from "../../src/auth/access.ts";
import { securityMiddleware } from "../../src/security.ts";
import { TestClock } from "effect/testing";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { Clock, Effect, Layer, Logger, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { IpNetwork } from "effect/net";
import { administratorPermissions } from "@usine/core/access";
import { assert, describe, it } from "@effect/vitest";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { enrollAtStart, seedOperator } from "../../src/auth/authentication.ts";
import { GitHubSignIn } from "../../src/auth/github.ts";
import { AuthStore } from "../../src/auth/store.ts";
import { secretHash } from "../../src/auth/crypto.ts";
import { PostedWithSession } from "@usine/core/conversation";
import {
  GitHubAuthorizationFailed,
  GitHubSignInOff,
  PersonalIdentityMembers,
  PersonalIdentityOnly,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import {
  GitHubUser,
  InstanceToken,
  Member,
  OperationId,
  TokenId,
  TokenName,
} from "../../src/auth/model.ts";
import { authFixture, alice, bob, carol, localSecret, memberAccessOf } from "./fixture.ts";

const request = (
  app: { readonly handler: (request: Request) => Promise<Response> },
  path: string,
  method = "GET",
  body?: Readonly<Record<string, string>>,
  headers: Record<string, string> = {},
) => {
  const options: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...headers },
  };
  if (body !== undefined) options.body = jsonKey(body);
  return app.handler(new Request(`https://usine.example${path}`, options));
};
const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
const linkToken = (url: string) =>
  new URLSearchParams(new URL(url).hash.slice(1)).get("link") ?? "";
const from = (peer: string, forwardedFor?: string) =>
  Effect.provideService(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(
      new Request("https://usine.example/api/auth/github", {
        headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
      }),
    ).modify({ remoteAddress: Option.some(peer) }),
  );

it.live(
  "requires authentication even from loopback, binds cookie writes to CSRF, and revokes sessions",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture();
      const { routes, guard } = authenticatedRoutes(services);
      const app = HttpRouter.toWebHandler(
        Layer.mergeAll(
          routes,
          HttpRouter.add(
            "POST",
            "/api/future-route",
            Effect.map(ActingMember, (member) =>
              HttpServerResponse.jsonUnsafe({ actor: Option.getOrNull(member) }),
            ),
          ).pipe(Layer.provide(guard.layer)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      assert.equal(
        (yield* Effect.promise(() =>
          request(app, "/api/future-route", "POST", {}, { "x-forwarded-for": "127.0.0.1" }),
        )).status,
        401,
      );

      assert.equal(
        (yield* Effect.promise(() =>
          request(app, "/api/future-route", "POST", {}, { authorization: "Bearer invalid" }),
        )).status,
        401,
      );
      const currentLink = yield* services.authentication.link;
      const token = linkToken(currentLink);
      const response = yield* Effect.promise(() =>
        request(app, "/api/auth/link/consume", "POST", { token }),
      );
      assert.equal(response.status, 200);
      const cookies = response.headers.getSetCookie();
      assert.isTrue(
        cookies.some(
          (value) =>
            value.startsWith("usine_session=") &&
            value.includes("HttpOnly") &&
            value.includes("Secure") &&
            value.includes("SameSite=Strict"),
        ),
      );
      const headers = { cookie: cookie(response) };

      assert.equal(
        (yield* Effect.promise(() => request(app, "/api/auth/link/consume", "POST", { token })))
          .status,
        401,
      );
      const decodedValue4 = yield* Effect.promise(() =>
        request(app, "/api/future-route", "POST", {}, headers),
      );
      assert.equal(decodedValue4.status, 403);
      const session = yield* Effect.promise(() =>
        request(app, "/api/auth/session", "GET", undefined, headers),
      );
      const responseBody = yield* Effect.promise(() => session.json());
      const { csrf } = yield* Schema.decodeUnknownEffect(Schema.Struct({ csrf: Schema.String }))(
        responseBody,
      );
      const authorized = { ...headers, "x-usine-csrf": csrf };
      const action = yield* Effect.promise(() =>
        request(app, "/api/future-route", "POST", {}, authorized),
      );
      const currentResponseBody = yield* Effect.promise(() => action.json());
      assert.deepEqual(currentResponseBody, { actor: "alice" });
      const decodedValue5 = yield* Effect.promise(() =>
        request(app, "/api/auth/sign-out", "POST", {}, authorized),
      );
      assert.equal(decodedValue5.status, 200);
      const decodedValue6 = yield* Effect.promise(() =>
        request(app, "/api/tokens", "GET", undefined, headers),
      );
      assert.equal(decodedValue6.status, 401);
    }).pipe(Effect.scoped),
);

it.live("enrolls the first admin only after a setup link and a cookie-bound GitHub web flow", () =>
  Effect.gen(function* () {
    const services = yield* authFixture([]);
    const { routes } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(
      Layer.merge(routes, securityMiddleware(services.authentication)),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const anonymous = yield* Effect.promise(() => request(app, "/api/auth/github"));
    const anonymousState =
      new URL(anonymous.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const refused = yield* Effect.promise(() =>
      request(app, `/api/auth/callback?state=${anonymousState}&code=fake`, "GET", undefined, {
        cookie: cookie(anonymous),
      }),
    );
    assert.include(refused.headers.get("location") ?? "", "not%20a%20member");
    const currentMembers = yield* services.store.members;
    assert.deepEqual(currentMembers, []);
    const currentLink = yield* services.authentication.link;
    const token = linkToken(currentLink);
    const opened = yield* Effect.promise(() =>
      request(app, "/api/auth/link/consume", "POST", { token }),
    );
    const started = yield* Effect.promise(() =>
      request(app, "/api/auth/github", "GET", undefined, { cookie: cookie(opened) }),
    );
    const state = new URL(started.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const mismatch = yield* Effect.promise(() =>
      request(app, `/api/auth/callback?state=${state}&code=fake`),
    );
    assert.include(mismatch.headers.get("location") ?? "", "could%20not%20be%20verified");
    const completed = yield* Effect.promise(() =>
      request(app, `/api/auth/callback?state=${state}&code=fake`, "GET", undefined, {
        cookie: cookie(started),
      }),
    );
    assert.equal(completed.headers.get("location"), "/setup");

    assert.equal((yield* services.store.members)[0]?.login, alice.login);

    assert.equal(
      (yield* Effect.promise(() =>
        request(app, "/api/members", "GET", undefined, { cookie: cookie(completed) }),
      )).status,
      200,
    );

    assert.equal(
      (yield* Effect.promise(() =>
        request(app, "/api/members", "GET", undefined, { cookie: cookie(opened) }),
      )).status,
      401,
    );
    assert.include(services.seen, "https://api.github.com/user");
  }).pipe(Effect.scoped),
);

it.live("issues a device token once, refuses non-members, and expires one-time links", () =>
  Effect.gen(function* () {
    const services = yield* authFixture();
    const started = yield* services.authentication.startDevice(TokenName.make("Laptop"));
    yield* TestClock.adjust("2 seconds");
    const result = yield* services.authentication.pollDevice(Redacted.value(started.id));
    assert.isTrue(Option.isSome(result));
    if (Option.isNone(result)) return;
    const access = yield* services.authentication.authenticate(Redacted.value(result.value.secret));
    assert.equal(Option.getOrNull(access.member)?.login, alice.login);

    assert.equal(
      (yield* services.authentication.pollDevice(Redacted.value(started.id)).pipe(Effect.flip))
        .code,
      "auth.sign_in_expired",
    );
    const outsiders = yield* authFixture([alice], bob);
    const outsider = yield* outsiders.authentication.startDevice(TokenName.make("Laptop"));
    yield* TestClock.adjust("2 seconds");

    assert.equal(
      (yield* outsiders.authentication.pollDevice(Redacted.value(outsider.id)).pipe(Effect.flip))
        .code,
      "auth.not_a_member",
    );
    const currentLink = yield* services.authentication.link;
    const token = linkToken(currentLink);
    yield* TestClock.adjust("11 minutes");

    assert.equal(
      (yield* services.authentication.consumeLink(token).pipe(Effect.flip)).code,
      "auth.link_invalid",
    );
    const local = yield* services.authentication.authenticate(localSecret);
    assert.isTrue(Option.isNone(local.member));
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
);

it.live("limits repeated sign-in requests and refuses cross-site link consumption", () =>
  Effect.gen(function* () {
    const services = yield* authFixture();
    const { routes } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(
      Layer.merge(routes, securityMiddleware(services.authentication)),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const currentLink = yield* services.authentication.link;
    const token = linkToken(currentLink);

    assert.equal(
      (yield* Effect.promise(() =>
        request(
          app,
          "/api/auth/link/consume",
          "POST",
          { token },
          { origin: "https://other.example" },
        ),
      )).status,
      403,
    );
    yield* services.authentication.consumeLink(token);
    for (let count = 1; count < 60; count++) yield* services.authentication.link;

    assert.equal((yield* services.authentication.link.pipe(Effect.flip)).code, "auth.rate_limited");
    const started = yield* services.authentication.startDevice(TokenName.make("Phone"));

    assert.equal(
      (yield* services.authentication.pollDevice(Redacted.value(started.id)).pipe(Effect.flip))
        .code,
      "auth.poll_too_soon",
    );
  }).pipe(Effect.scoped),
);

it.live("reads the client address from X-Forwarded-For only behind a trusted proxy", () =>
  Effect.gen(function* () {
    const direct = (yield* authFixture()).authentication;
    for (let count = 0; count < 60; count++)
      yield* direct.startWeb(false).pipe(from("127.0.0.1", `203.0.113.${count}`));

    assert.equal(
      (yield* direct.startWeb(false).pipe(from("127.0.0.1", "198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );

    const proxied = (yield* authFixture([alice], alice, () => administratorPermissions, undefined, [
      IpNetwork.fromStringUnsafe("127.0.0.0/8"),
    ])).authentication;
    for (let count = 0; count < 60; count++)
      yield* proxied.startWeb(false).pipe(from("192.0.2.1", `203.0.113.${count}`));
    assert.equal(
      (yield* proxied.startWeb(false).pipe(from("192.0.2.1", "198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );
    for (let count = 0; count < 60; count++)
      yield* proxied
        .startWeb(false)
        .pipe(from("127.0.0.1", `198.51.100.${count}, 203.0.113.7, 127.0.0.2`));
    yield* proxied.startWeb(false).pipe(from("127.0.0.1", "198.51.100.201, 203.0.113.9"));

    assert.equal(
      (yield* proxied
        .startWeb(false)
        .pipe(from("127.0.0.1", "198.51.100.200, 203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* proxied.startWeb(false).pipe(from("127.0.0.1", "203.0.113.8"));
  }).pipe(Effect.scoped),
);

it.live("doesn't count a client's refused requests toward the instance-wide ceiling", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture();
    for (let count = 0; count < 700; count++)
      yield* auth.startWeb(false).pipe(from("203.0.113.7"), Effect.ignore);

    assert.equal(
      (yield* auth.startWeb(false).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false).pipe(from("198.51.100.4"));
  }).pipe(Effect.scoped),
);

it.live("resets the client limit and the instance-wide ceiling after a minute", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture();
    for (let count = 0; count < 60; count++) yield* auth.startWeb(false).pipe(from("203.0.113.7"));
    assert.equal(
      (yield* auth.startWeb(false).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("59 seconds");
    assert.equal(
      (yield* auth.startWeb(false).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("1 second");
    yield* auth.startWeb(false).pipe(from("203.0.113.7"));

    yield* TestClock.adjust("1 minute");
    for (let client = 1; client <= 10; client++)
      for (let count = 0; count < 60; count++)
        yield* auth.startWeb(false).pipe(from(`192.0.2.${client}`));
    assert.equal(
      (yield* auth.startWeb(false).pipe(from("198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("1 minute");
    yield* auth.startWeb(false).pipe(from("198.51.100.4"));
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
);

it.live("reads X-Forwarded-For entries that carry a port", () =>
  Effect.gen(function* () {
    const auth = (yield* authFixture([alice], alice, () => administratorPermissions, undefined, [
      IpNetwork.fromStringUnsafe("127.0.0.0/8"),
    ])).authentication;
    for (let count = 0; count < 60; count++)
      yield* auth.startWeb(false).pipe(from("127.0.0.1", `203.0.113.7:${4000 + count}`));
    assert.equal(
      (yield* auth.startWeb(false).pipe(from("127.0.0.1", "203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false).pipe(from("127.0.0.1", "203.0.113.8:5000"));

    for (let count = 0; count < 60; count++)
      yield* auth.startWeb(false).pipe(from("127.0.0.1", `[2001:db8::1]:${4000 + count}`));
    assert.equal(
      (yield* auth.startWeb(false).pipe(from("127.0.0.1", "2001:db8::1"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false).pipe(from("127.0.0.1", "[2001:db8::2]:443"));
  }).pipe(Effect.scoped),
);

it.live(
  "counts against the trusted proxy and warns when its X-Forwarded-For entry isn't an IP",
  () =>
    Effect.gen(function* () {
      const logs: Array<{
        readonly level: string;
        readonly message: unknown;
        readonly fields: unknown;
      }> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        const [text, fields] = Array.isArray(message) ? message : [message];
        logs.push({ level: logLevel, message: text, fields });
      });
      const auth = (yield* authFixture([alice], alice, () => administratorPermissions, undefined, [
        IpNetwork.fromStringUnsafe("127.0.0.0/8"),
      ])).authentication;
      for (let count = 0; count < 60; count++)
        yield* auth.startWeb(false).pipe(from("127.0.0.1", `198.51.100.${count}, unknown`));
      const refused = yield* auth
        .startWeb(false)
        .pipe(from("127.0.0.1", "198.51.100.200, unknown"), Effect.flip, Effect.withLogger(logger));
      assert.equal(refused.code, "auth.rate_limited");
      yield* auth.startWeb(false).pipe(from("127.0.0.2", "198.51.100.200, unknown"));

      assert.deepInclude(logs, {
        level: "Warn",
        message:
          "A trusted proxy sent an X-Forwarded-For entry that isn't an IP address; counting sign-in requests against the proxy",
        fields: {
          endpoint: "web",
          client: "127.0.0.1",
          forwardedFor: "198.51.100.200, unknown",
        },
      });
      assert.deepInclude(logs, {
        level: "Warn",
        message: "Sign-in rate limit reached for a client",
        fields: { endpoint: "web", client: "127.0.0.1", source: "unreadable-forwarded-entry" },
      });
    }).pipe(Effect.scoped),
);

it.live(
  "restricts link issuance to the local credential and binds links to the original member",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture([alice, bob], bob);
      const { routes } = authenticatedRoutes(services);
      const app = HttpRouter.toWebHandler(
        Layer.merge(routes, securityMiddleware(services.authentication)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const web = yield* services.authentication.startWeb(false);
      const bobSession = yield* services.authentication.finishWeb(
        Redacted.value(web.state),
        "fake",
      );
      const headers = { authorization: `Bearer ${Redacted.value(bobSession.secret)}` };
      const decodedValue16 = yield* Effect.promise(() =>
        request(app, "/api/auth/link", "POST", {}, headers),
      );
      assert.equal(decodedValue16.status, 403);

      assert.equal(
        (yield* Effect.promise(() =>
          request(
            app,
            "/api/auth/link",
            "POST",
            {},
            {
              cookie: `usine_session=${Redacted.value(bobSession.secret)}`,
              "x-usine-csrf": bobSession.csrf,
            },
          ),
        )).status,
        403,
      );
      const response = yield* Effect.promise(() =>
        request(app, "/api/auth/link", "POST", {}, { authorization: `Bearer ${localSecret}` }),
      );
      assert.equal(response.status, 200);
      const responseBody = yield* Effect.promise(() => response.json());
      const { url } = yield* Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String }))(
        responseBody,
      );
      yield* services.store.remove(alice.id);

      assert.equal(
        (yield* services.authentication.consumeLink(linkToken(url)).pipe(Effect.flip)).code,
        "auth.link_invalid",
      );
      const setup = yield* authFixture([]);
      const currentLink = yield* setup.authentication.link;
      const setupSession = yield* setup.authentication.consumeLink(linkToken(currentLink));
      const setupApp = HttpRouter.toWebHandler(authenticatedRoutes(setup).routes, {
        disableLogger: true,
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => setupApp.dispose()));

      assert.equal(
        (yield* Effect.promise(() =>
          request(
            setupApp,
            "/api/auth/link",
            "POST",
            {},
            { authorization: `Bearer ${Redacted.value(setupSession.secret)}` },
          ),
        )).status,
        403,
      );
    }).pipe(Effect.scoped),
);

it.live(
  "with a personal identity, signs in only its account, through the link, and keeps the other members",
  () =>
    Effect.gen(function* () {
      const services = yield* authFixture([alice, bob], bob);
      const { authentication: auth } = services;
      const { routes } = authenticatedRoutes(services);
      const app = HttpRouter.toWebHandler(
        Layer.merge(routes, securityMiddleware(services.authentication)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const web = yield* auth.startWeb(false);
      const bobSession = yield* auth.finishWeb(Redacted.value(web.state), "fake");
      const asBob = { authorization: `Bearer ${Redacted.value(bobSession.secret)}` };
      const laptop = yield* auth.startWeb(false);
      const bobLaptop = yield* auth.finishWeb(Redacted.value(laptop.state), "fake");
      const asBobLaptop = { authorization: `Bearer ${Redacted.value(bobLaptop.secret)}` };
      const asLocal = { authorization: `Bearer ${localSecret}` };
      const call = (
        path: string,
        method = "GET",
        headers = asLocal,
        body?: Record<string, string>,
      ) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() => request(app, path, method, body, headers));
          const json = yield* Effect.promise(() => response.json());
          return { status: response.status, body: json };
        });

      const only = GitHubUser.make({ id: carol.id, login: carol.login });
      yield* auth.setSoleMember(Option.some(only));
      const members = yield* services.store.members;
      assert.deepEqual(
        members.map(({ login }) => login),
        ["alice", "bob", "carol"],
      );
      const info = yield* call("/api/auth/info");
      assert.deepEqual(info.body, { github: false });

      const refusal = "This instance acts on GitHub as carol, so only carol can sign in.";
      // A refused member reads why, so the web UI can show it with a sign-out action.
      const session = yield* call("/api/auth/session", "GET", asBob);
      assert.equal(session.status, 200);
      assert.deepInclude(session.body, {
        member: { ...bob },
        permissions: [],
        operations: [],
        refusal,
      });
      const refused = yield* call("/api/members", "GET", asBob);
      assert.equal(refused.status, 403);
      assert.deepInclude(refused.body, {
        code: "access.denied",
        data: {
          reason: "personal_identity",
          permission: "admin",
          operation: "authentication.members",
          scope: "instance",
          project: "",
        },
      });
      const strict = yield* auth.authenticate(Redacted.value(bobSession.secret)).pipe(Effect.flip);
      assert.deepEqual(strict, apiError(PersonalIdentityOnly, { login: "carol" }));
      assert.equal(strict.message, refusal);
      const posting = yield* auth.postingAccess(bob.id, PostedWithSession.make()).pipe(Effect.flip);
      assert.equal(posting.code, "auth.personal_identity_only");
      const signedOut = yield* call("/api/auth/sign-out", "POST", asBobLaptop, {});
      assert.deepEqual(signedOut, { status: 200, body: { ok: true } });

      const signIn = apiError(GitHubSignInOff, { login: "carol" });
      const webRefused = yield* auth.startWeb(false).pipe(Effect.flip);
      assert.deepEqual(webRefused, signIn);
      const device = yield* auth.startDevice(TokenName.make("Laptop")).pipe(Effect.flip);
      assert.deepEqual(device, signIn);

      const link = yield* auth.link;
      const linked = yield* auth.consumeLink(linkToken(link));
      const access = yield* auth.authenticate(Redacted.value(linked.secret));
      assert.equal(Option.getOrNull(access.member)?.login, "carol");

      const added = yield* call("/api/members", "POST", asLocal, { login: "dave" });
      assert.deepEqual(added, {
        status: 409,
        body: {
          code: "auth.personal_identity_members",
          data: { login: "carol", action: "add" },
          message:
            "Members can't be added while this instance acts on GitHub as carol. Create a GitHub App to add members.",
        },
      });
      const removed = yield* auth.removeMember(carol.id).pipe(Effect.flip);
      assert.deepEqual(
        removed,
        apiError(PersonalIdentityMembers, { login: "carol", action: "remove" }),
      );

      yield* auth.setSoleMember(Option.none());
      const restored = yield* call("/api/auth/session", "GET", asBob);
      assert.equal(restored.status, 200);
      assert.notProperty(restored.body, "refusal");
      const revoked = yield* call("/api/auth/session", "GET", asBobLaptop);
      assert.equal(revoked.status, 401);
      const reopened = yield* call("/api/auth/info");
      assert.deepEqual(reopened.body, { github: true });
    }).pipe(Effect.scoped),
);

it.live("ends the setup sessions when a personal identity's account becomes the sole member", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture([]);
    const link = yield* auth.link;
    const setup = yield* auth.consumeLink(linkToken(link));
    const before = yield* auth.authenticate(Redacted.value(setup.secret));
    assert.equal(before.credential, "bootstrap");
    yield* auth.setSoleMember(Option.some(GitHubUser.make({ id: carol.id, login: carol.login })));
    const after = yield* auth.authenticate(Redacted.value(setup.secret)).pipe(Effect.flip);
    assert.equal(after.code, "auth.unauthenticated");
  }).pipe(Effect.scoped),
);

describe("enrollAtStart", () => {
  /** Runs `enrollAtStart` against the store of `services`, whose GitHub lookup finds bob. */
  const enroll = (
    services: Effect.Success<ReturnType<typeof authFixture>>,
    identity: "app" | "personal",
    operator: Option.Option<OperatorLogin>,
  ) =>
    enrollAtStart({ github: { identity }, operator }).pipe(
      Effect.provideService(AuthStore, services.store),
      Effect.provideService(MemberAccess, memberAccessOf(services.store)),
      Effect.provideService(GitHubSignIn, services.github),
    );

  it.live("enrolls no operator with a personal identity, whose account is enrolled later", () =>
    Effect.gen(function* () {
      const services = yield* authFixture([], bob);
      yield* enroll(services, "personal", Option.some(bob.login));
      const members = yield* services.store.members;
      assert.deepEqual(members, []);
      assert.deepEqual(services.seen, []);
    }).pipe(Effect.scoped),
  );

  it.live(
    "removes the member that a personal identity enrolled, then enrolls the operator, with the App",
    () =>
      Effect.gen(function* () {
        const enrolledByIdentity = Member.make({ ...alice, personalIdentity: true });
        const services = yield* authFixture([enrolledByIdentity], bob);
        yield* enroll(services, "app", Option.some(bob.login));
        const members = yield* services.store.members;
        assert.deepEqual(
          members.map(({ id }) => id),
          [bob.id],
        );
      }).pipe(Effect.scoped),
  );
});

it.live("keeps valid sign-ins available after invalid challenges exhaust their limits", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture();
    const currentLink = yield* auth.link;
    const link = linkToken(currentLink);
    const web = yield* auth.startWeb(false);
    const device = yield* auth.startDevice(TokenName.make("Phone"));
    for (let count = 0; count < 61; count++) {
      const limited = count < 60 ? undefined : "auth.rate_limited";

      assert.equal(
        (yield* auth.consumeLink("invalid").pipe(Effect.flip)).code,
        limited ?? "auth.link_invalid",
      );

      assert.equal(
        (yield* auth.finishWeb("invalid", "fake").pipe(Effect.flip)).code,
        limited ?? "auth.sign_in_expired",
      );

      assert.equal(
        (yield* auth.pollDevice("invalid").pipe(Effect.flip)).code,
        limited ?? "auth.sign_in_expired",
      );
    }
    yield* auth.consumeLink(link);
    yield* auth.finishWeb(Redacted.value(web.state), "fake");
    yield* TestClock.adjust("2 seconds");
    const deviceResult = yield* auth.pollDevice(Redacted.value(device.id));
    assert.isTrue(Option.isSome(deviceResult));
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
);

it.live("persists a GitHub login rename through web and device sign-in", () =>
  Effect.gen(function* () {
    const renamed = Member.make({ ...alice, login: OperatorLogin.make("alice-renamed") });
    for (const flow of ["web", "device"] as const) {
      const { authentication: auth, store } = yield* authFixture([alice], renamed);
      const signIn =
        flow === "web"
          ? Effect.gen(function* () {
              const started = yield* auth.startWeb(false);
              return yield* auth.finishWeb(Redacted.value(started.state), "fake");
            })
          : Effect.gen(function* () {
              const started = yield* auth.startDevice(TokenName.make("Phone"));
              yield* TestClock.adjust("2 seconds");
              const issued = yield* auth.pollDevice(Redacted.value(started.id));
              assert.isTrue(Option.isSome(issued));
              if (Option.isNone(issued)) return yield* Effect.die("Expected a device token");
              return issued.value;
            });
      const session = yield* signIn;
      const access = yield* auth.authenticate(Redacted.value(session.secret));
      assert.equal(Option.getOrNull(access.member)?.login, renamed.login);
      const currentMembers = yield* store.members;
      assert.deepEqual(currentMembers, [renamed]);
      yield* store.add(Member.make({ ...bob, login: alice.login }), false);
    }
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
);

it.live("defers operator enrollment when GitHub is unavailable and retries on the next start", () =>
  Effect.gen(function* () {
    const services = yield* authFixture([]);
    const seed = seedOperator(Option.some(alice.login)).pipe(
      Effect.provideService(AuthStore, services.store),
      Effect.provideService(MemberAccess, memberAccessOf(services.store)),
    );
    yield* seed.pipe(
      Effect.provideService(GitHubSignIn, {
        ...services.github,
        lookup: () => Effect.fail(apiError(GitHubAuthorizationFailed, {})),
      }),
    );
    const currentMembers = yield* services.store.members;
    assert.deepEqual(currentMembers, []);
    yield* seed.pipe(Effect.provideService(GitHubSignIn, services.github));

    assert.equal((yield* services.store.members)[0]?.id, alice.id);
  }).pipe(Effect.scoped),
);

type TokenBody = {
  readonly name?: string;
  readonly scopes: ReadonlyArray<{
    readonly permission: string;
    readonly scope: { readonly _tag: string };
  }>;
  readonly operations?: ReadonlyArray<string> | null;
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
