import { ServerOrigin } from "../../src/deployment.ts";
import { NodeCrypto } from "@effect/platform-node";
import { MemberAccess } from "../../src/auth/access.ts";
import { administratorPermissions, type PermissionGrant } from "@usine/core/access";
import { AppOrigin, UiOrigin } from "@usine/config/factory";
import { localActor, OperatorLogin } from "@usine/core/operator";
import { ConfigProvider, Context, Effect, Layer, Option, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { IpNetwork } from "effect/net";
import { Authentication, authenticationLayer } from "../../src/auth/authentication.ts";
import { GitHubSignIn, githubSignInLayer } from "../../src/auth/github.ts";
import { memoryAuthLayer } from "../../src/auth/memory.ts";
import { GitHubUserId, Member } from "../../src/auth/model.ts";
import { AuthStore } from "../../src/auth/store.ts";

export const localSecret = "l".repeat(43);
export const alice = Member.make({
  id: GitHubUserId.make(1),
  login: OperatorLogin.make("alice"),
  addedAt: 1,
  addedBy: OperatorLogin.make("alice"),
});
export const bob = Member.make({
  id: GitHubUserId.make(2),
  login: OperatorLogin.make("bob"),
  addedAt: 2,
  addedBy: alice.login,
});
export const carol = Member.make({
  id: GitHubUserId.make(3),
  login: OperatorLogin.make("carol"),
  addedAt: 3,
  addedBy: localActor,
});
/**
 * A `MemberAccess` over `store` that grants `permissions` to every member, admits the account of a
 * personal identity by adding it when it isn't a member, and releases the members it added. It
 * keeps no role bindings.
 */
export const memberAccessOf = (
  store: AuthStore["Service"],
  permissions: () => ReadonlyArray<PermissionGrant> = () => [],
): MemberAccess["Service"] => ({
  permissions: () => Effect.sync(permissions),
  remove: store.remove,
  enroll: (member) => store.add(member, true),
  admitPersonalIdentity: (user) =>
    Effect.gen(function* () {
      const known = (yield* store.members).find(({ id }) => id === user.id);
      if (known !== undefined) return known;
      const member = Member.make({
        ...user,
        addedAt: 3,
        addedBy: localActor,
        personalIdentity: true,
      });
      yield* store.add(member, false);
      return member;
    }),
  releasePersonalIdentity: Effect.gen(function* () {
    const members = yield* store.members;
    for (const { id, personalIdentity } of members)
      if (personalIdentity === true) yield* store.release(id);
  }),
});
export const authFixture = (
  initial: ReadonlyArray<Member> = [alice],
  identity = alice,
  permissions: () => ReadonlyArray<PermissionGrant> = () => administratorPermissions,
  wrapStore: (store: AuthStore["Service"]) => AuthStore["Service"] = (store) => store,
  trustedProxies: ReadonlyArray<IpNetwork.IpNetwork> = [],
  origin = "https://usine.example",
  uiUrl = Option.some(origin),
) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    const client = HttpClient.make((request) => {
      seen.push(request.url);
      const payload = request.url.endsWith("/login/device/code")
        ? {
            device_code: "github-device-secret",
            user_code: "ABCD-EFGH",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 1,
          }
        : request.url.endsWith("/login/oauth/access_token")
          ? { access_token: "github-user-secret" }
          : identity;
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(payload)));
    });
    const storeContext = yield* Layer.build(memoryAuthLayer);
    const store = Context.get(storeContext, AuthStore);
    yield* Effect.forEach(initial, (member) => store.add(member, false));
    const githubContext = yield* Layer.build(
      githubSignInLayer().pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              USINE_GITHUB_CLIENT_ID: "Iv1.fake",
              USINE_GITHUB_CLIENT_SECRET: "app-secret",
            }),
          ),
        ),
      ),
    );
    const github = Context.get(githubContext, GitHubSignIn);
    const context = yield* Layer.build(
      authenticationLayer({
        origin: ServerOrigin.make(origin),
        uiUrl: Option.map(uiUrl, (url) => UiOrigin.make(url)),
        signInLinkCommand: "npm run usine -- sign-in-link",
        origins: [UiOrigin.make("https://client.example"), AppOrigin.make("myapp://client")],
        localToken: Redacted.make(localSecret),
        trustedProxies,
      }).pipe(
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.succeed(AuthStore, wrapStore(store))),
        Layer.provide(Layer.succeed(MemberAccess, memberAccessOf(store, permissions))),
        Layer.provide(Layer.succeed(GitHubSignIn, github)),
      ),
    );
    return { store, github, authentication: Context.get(context, Authentication), seen };
  });
