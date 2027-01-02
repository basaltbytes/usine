import { MemberAccess } from "../../src/auth/access.ts";
import { securityMiddleware } from "../../src/security.ts";
import { TestClock } from "effect/testing";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { Effect, Layer, Logger, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { IpNetwork } from "effect/net";
import { RuleSaver } from "@usine/config/configuration";
import { administratorPermissions, InstanceScope } from "@usine/core/access";
import { assert, describe, it } from "@effect/vitest";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { enrollAtStart, seedOperator } from "../../src/auth/enrollment.ts";
import { GitHubSignIn } from "../../src/auth/github.ts";
import { AuthStore } from "../../src/auth/store.ts";
import { PostedWithSession, PostedWithToken } from "@usine/core/conversation";
import {
  GitHubAuthorizationFailed,
  GitHubSignInOff,
  PersonalIdentityMembers,
  PersonalIdentityOnly,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { GitHubUser, Member, TokenName, OperationId } from "../../src/auth/model.ts";
import { authFixture, alice, bob, carol, localSecret, memberAccessOf } from "./fixture.ts";
import { cookie, linkToken, request } from "./requests.ts";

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
            Effect.zipWith(ActingMember, RuleSaver, (member, saver) =>
              HttpServerResponse.jsonUnsafe({
                actor: Option.getOrNull(member),
                saver: saver?.credential,
              }),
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

      const reused = yield* Effect.promise(() =>
        request(app, "/api/auth/link/consume", "POST", { token }),
      );
      assert.equal(reused.status, 401);
      const reusedBody = yield* Effect.promise(() => reused.json());
      // `usine` alone isn't a command in a folder that installs the server with npm.
      assert.deepInclude(reusedBody, {
        code: "auth.link_invalid",
        message:
          "This sign-in link expired or was already used. Run npm run usine -- sign-in-link for a new link.",
      });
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
      assert.deepEqual(currentResponseBody, {
        actor: "alice",
        saver: { _tag: "PostedWithSession" },
      });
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
    assert.equal(completed.headers.get("location"), "https://usine.example/setup");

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
    const started = yield* services.authentication.startDevice({ name: TokenName.make("Laptop") });
    yield* TestClock.adjust("2 seconds");
    const result = yield* services.authentication.pollDevice(Redacted.value(started.id));
    assert.isTrue(Option.isSome(result));
    if (Option.isNone(result)) return;
    const access = yield* services.authentication.authenticate(Redacted.value(result.value.secret));
    assert.equal(Option.getOrNull(access.member)?.login, alice.login);
    const { guard } = authenticatedRoutes(services);
    const app = HttpRouter.toWebHandler(
      HttpRouter.add(
        "GET",
        "/api/saver",
        Effect.map(RuleSaver, (saver) => HttpServerResponse.jsonUnsafe(saver?.credential ?? null)),
      ).pipe(Layer.provide(guard.layer)),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const saverFor = (secret: Redacted.Redacted<string>) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          request(app, "/api/saver", "GET", undefined, {
            authorization: "Bearer " + Redacted.value(secret),
          }),
        );
        assert.strictEqual(response.status, 200);
        return yield* Effect.promise(() => response.json());
      });
    const deviceToken = yield* Effect.fromOption(access.token);
    const posted = PostedWithToken.make({ tokenId: deviceToken.id });
    const deviceSaver = yield* saverFor(result.value.secret);
    assert.deepEqual(deviceSaver, { _tag: "PostedWithToken", tokenId: deviceToken.id });
    const turn = yield* services.authentication.turnCredential(
      alice.id,
      InstanceScope.make(),
      posted,
    );
    const call = yield* services.authentication.callCredential(
      alice.id,
      posted,
      administratorPermissions,
      OperationId.make("operator.retry"),
    );
    const turnSaver = yield* saverFor(turn);
    const callSaver = yield* saverFor(call);
    assert.isNull(turnSaver);
    assert.isNull(callSaver);

    assert.equal(
      (yield* services.authentication.pollDevice(Redacted.value(started.id)).pipe(Effect.flip))
        .code,
      "auth.sign_in_expired",
    );
    const outsiders = yield* authFixture([alice], bob);
    const outsider = yield* outsiders.authentication.startDevice({
      name: TokenName.make("Laptop"),
    });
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
      (yield* services.authentication.consumeLink(token, Option.none()).pipe(Effect.flip)).code,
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
    yield* services.authentication.consumeLink(token, Option.none());
    for (let count = 1; count < 60; count++) yield* services.authentication.link;

    assert.equal((yield* services.authentication.link.pipe(Effect.flip)).code, "auth.rate_limited");
    const started = yield* services.authentication.startDevice({ name: TokenName.make("Phone") });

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
      yield* direct.startWeb(false, Option.none()).pipe(from("127.0.0.1", `203.0.113.${count}`));

    assert.equal(
      (yield* direct
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", "198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );

    const proxied = (yield* authFixture([alice], alice, () => administratorPermissions, undefined, [
      IpNetwork.fromStringUnsafe("127.0.0.0/8"),
    ])).authentication;
    for (let count = 0; count < 60; count++)
      yield* proxied.startWeb(false, Option.none()).pipe(from("192.0.2.1", `203.0.113.${count}`));
    assert.equal(
      (yield* proxied
        .startWeb(false, Option.none())
        .pipe(from("192.0.2.1", "198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );
    for (let count = 0; count < 60; count++)
      yield* proxied
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", `198.51.100.${count}, 203.0.113.7, 127.0.0.2`));
    yield* proxied
      .startWeb(false, Option.none())
      .pipe(from("127.0.0.1", "198.51.100.201, 203.0.113.9"));

    assert.equal(
      (yield* proxied
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", "198.51.100.200, 203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* proxied.startWeb(false, Option.none()).pipe(from("127.0.0.1", "203.0.113.8"));
  }).pipe(Effect.scoped),
);

it.live("doesn't count a client's refused requests toward the instance-wide ceiling", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture();
    for (let count = 0; count < 700; count++)
      yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"), Effect.ignore);

    assert.equal(
      (yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false, Option.none()).pipe(from("198.51.100.4"));
  }).pipe(Effect.scoped),
);

it.live("resets the client limit and the instance-wide ceiling after a minute", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture();
    for (let count = 0; count < 60; count++)
      yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"));
    assert.equal(
      (yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("59 seconds");
    assert.equal(
      (yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("1 second");
    yield* auth.startWeb(false, Option.none()).pipe(from("203.0.113.7"));

    yield* TestClock.adjust("1 minute");
    for (let client = 1; client <= 10; client++)
      for (let count = 0; count < 60; count++)
        yield* auth.startWeb(false, Option.none()).pipe(from(`192.0.2.${client}`));
    assert.equal(
      (yield* auth.startWeb(false, Option.none()).pipe(from("198.51.100.4"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* TestClock.adjust("1 minute");
    yield* auth.startWeb(false, Option.none()).pipe(from("198.51.100.4"));
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
);

it.live("reads X-Forwarded-For entries that carry a port", () =>
  Effect.gen(function* () {
    const auth = (yield* authFixture([alice], alice, () => administratorPermissions, undefined, [
      IpNetwork.fromStringUnsafe("127.0.0.0/8"),
    ])).authentication;
    for (let count = 0; count < 60; count++)
      yield* auth
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", `203.0.113.7:${4000 + count}`));
    assert.equal(
      (yield* auth
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", "203.0.113.7"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false, Option.none()).pipe(from("127.0.0.1", "203.0.113.8:5000"));

    for (let count = 0; count < 60; count++)
      yield* auth
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", `[2001:db8::1]:${4000 + count}`));
    assert.equal(
      (yield* auth
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", "2001:db8::1"), Effect.flip)).code,
      "auth.rate_limited",
    );
    yield* auth.startWeb(false, Option.none()).pipe(from("127.0.0.1", "[2001:db8::2]:443"));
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
        yield* auth
          .startWeb(false, Option.none())
          .pipe(from("127.0.0.1", `198.51.100.${count}, unknown`));
      const refused = yield* auth
        .startWeb(false, Option.none())
        .pipe(from("127.0.0.1", "198.51.100.200, unknown"), Effect.flip, Effect.withLogger(logger));
      assert.equal(refused.code, "auth.rate_limited");
      yield* auth.startWeb(false, Option.none()).pipe(from("127.0.0.2", "198.51.100.200, unknown"));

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
      const web = yield* services.authentication.startWeb(false, Option.none());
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

      const removed = yield* Effect.promise(() =>
        request(app, "/api/auth/link/consume", "POST", { token: linkToken(url) }),
      );
      assert.equal(removed.status, 401);
      const removedBody = yield* Effect.promise(() => removed.json());
      // A new link doesn't sign in a removed member, so the message doesn't name the command.
      assert.deepInclude(removedBody, {
        code: "auth.link_invalid",
        message: "This sign-in link is no longer valid.",
        data: {
          reason: "member_removed",
          signInLinkCommand: "npm run usine -- sign-in-link",
        },
      });
      const setup = yield* authFixture([]);
      const currentLink = yield* setup.authentication.link;
      const setupSession = yield* setup.authentication.consumeLink(
        linkToken(currentLink),
        Option.none(),
      );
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
      const web = yield* auth.startWeb(false, Option.none());
      const bobSession = yield* auth.finishWeb(Redacted.value(web.state), "fake");
      const asBob = { authorization: `Bearer ${Redacted.value(bobSession.secret)}` };
      const laptop = yield* auth.startWeb(false, Option.none());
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
      assert.deepEqual(info.body, {
        github: false,
        uiUrl: "https://usine.example",
        signInLinkCommand: "npm run usine -- sign-in-link",
      });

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
      const webRefused = yield* auth.startWeb(false, Option.none()).pipe(Effect.flip);
      assert.deepEqual(webRefused, signIn);
      const device = yield* auth.startDevice({ name: TokenName.make("Laptop") }).pipe(Effect.flip);
      assert.deepEqual(device, signIn);

      const link = yield* auth.link;
      const linked = yield* auth.consumeLink(linkToken(link), Option.none());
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
      assert.deepEqual(reopened.body, {
        github: true,
        uiUrl: "https://usine.example",
        signInLinkCommand: "npm run usine -- sign-in-link",
      });
    }).pipe(Effect.scoped),
);

it.live("ends the setup sessions when a personal identity's account becomes the sole member", () =>
  Effect.gen(function* () {
    const { authentication: auth } = yield* authFixture([]);
    const link = yield* auth.link;
    const setup = yield* auth.consumeLink(linkToken(link), Option.none());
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
    const web = yield* auth.startWeb(false, Option.none());
    const device = yield* auth.startDevice({ name: TokenName.make("Phone") });
    for (let count = 0; count < 61; count++) {
      const limited = count < 60 ? undefined : "auth.rate_limited";

      assert.equal(
        (yield* auth.consumeLink("invalid", Option.none()).pipe(Effect.flip)).code,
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
    yield* auth.consumeLink(link, Option.none());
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
              const started = yield* auth.startWeb(false, Option.none());
              return yield* auth.finishWeb(Redacted.value(started.state), "fake");
            })
          : Effect.gen(function* () {
              const started = yield* auth.startDevice({ name: TokenName.make("Phone") });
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
