// @module-tag timing
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { ConfigProvider, Console, Context, Deferred, Effect, Fiber, Layer, Option } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { webRequest } from "../../../../tooling/test/http.mts";
import { ServerOrigin } from "../../src/deployment.ts";
import { browserPage } from "../support/browser.ts";
import { authPageChecks } from "../support/auth-page.ts";
import { SignInCommand } from "../../src/cli.ts";
import { signIn } from "../../src/auth/cli.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { GitHubUser } from "../../src/auth/model.ts";
import { alice, authFixture } from "./fixture.ts";
import { cookie } from "./requests.ts";

it.live.each(["approve", "deny"])(
  "returns the browser decision to the CLI on a personal instance without the UI (%s)",
  (decision) =>
    Effect.gen(function* () {
      const context = yield* Layer.build(NodeHttpServer.layerTest);
      const address = Context.get(context, HttpServer.HttpServer).address;
      assert(address._tag !== "UnixPathAddress");
      const origin = ServerOrigin.make(`http://127.0.0.1:${address.port}`);
      const services = yield* authFixture(
        [alice],
        alice,
        undefined,
        undefined,
        [],
        origin,
        Option.none(),
      );
      const auth = services.authentication;
      yield* auth.setSoleMember(Option.some(GitHubUser.make({ id: alice.id, login: alice.login })));
      yield* authenticatedRoutes(services).routes.pipe(
        HttpRouter.serve,
        Layer.provide(Layer.succeedContext(context)),
        Layer.build,
      );
      const prompt = yield* Deferred.make<string>();
      const lines: string[] = [];
      const command = (action: "device" | "browser" | "auto") =>
        signIn(InstanceDirectory.make("/nonexistent"), SignInCommand.make({ origin, action })).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (message: string) => {
              const line = String(message);
              lines.push(line);
              const url = /Open (http:\/\/\S+) to sign in/u.exec(line)?.[1];
              if (url !== undefined) Deferred.doneUnsafe(prompt, Effect.succeed(url));
            },
          }),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ SSH_CONNECTION: "remote" }),
          ),
        );
      for (const action of ["auto", "device"] as const) {
        const refused = yield* command(action).pipe(Effect.flip);
        assert.include(refused.message, "--browser");
      }
      assert.include(lines.join(" "), "Using code entry");
      const cli = yield* command("browser").pipe(Effect.forkScoped);
      const url = yield* Deferred.await(prompt);
      const request = new URL(url).searchParams.get("request") ?? "";
      const link = yield* auth.link;
      assert.notInclude(link, "://");
      const signed = yield* webRequest(origin + "/api/auth/app/authorize/sign-in", {
        method: "POST",
        headers: { origin },
        body: new URLSearchParams({ request, link }),
        redirect: "manual",
      });
      assert.equal(signed.status, 303);
      const headers = { origin, cookie: cookie(signed) };
      const confirmation = yield* webRequest(url, { headers });
      const html = yield* Effect.promise(() => confirmation.text());
      const csrf = /name="csrf" value="([^"]+)"/u.exec(html)?.[1] ?? "";
      const answer = yield* webRequest(origin + "/api/auth/app/authorize", {
        method: "POST",
        headers,
        body: new URLSearchParams({ request, csrf, decision }),
      });
      const repeated = yield* webRequest(origin + "/api/auth/app/authorize", {
        method: "POST",
        headers,
        body: new URLSearchParams({ request, csrf, decision: "approve" }),
      });
      assert.equal(repeated.status, 404);
      const body = yield* Effect.promise(() => answer.clone().text());
      const target = new URL((/href="([^"]+)"/u.exec(body)?.[1] ?? "").replaceAll("&amp;", "&"));
      assert.equal(target.hostname, "127.0.0.1");
      const wrong = yield* webRequest(target.origin + "/return?request=wrong&code=wrong");
      assert.equal(wrong.status, 400);
      const complete = yield* webRequest(target);
      assert.equal(complete.status, 200);
      const page = yield* browserPage;
      const checkPage = yield* authPageChecks(page);
      yield* checkPage(answer, decision === "deny" ? "denied" : "approved", ["usine CLI"]);
      yield* checkPage(complete, decision === "deny" ? "denied" : "terminal is signed in", []);
      if (decision === "deny") {
        assert.equal(target.searchParams.get("error"), "denied");
        assert.isFalse(target.searchParams.has("code"));
        const refused = yield* Fiber.join(cli).pipe(Effect.flip);
        assert.equal(refused.message, "Sign-in was denied.");
        assert.notInclude(lines.join(" "), "Instance token");
        return;
      }
      yield* Fiber.join(cli);
      const token = /shown once\):\n(\S+)/u.exec(lines.join("\n"))?.[1] ?? "";
      const access = yield* auth.authenticate(token);
      assert.equal(Option.getOrUndefined(access.member)?.login, "alice");
      const closed = yield* webRequest(target).pipe(Effect.result);
      assert.equal(closed._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
  30000,
);
