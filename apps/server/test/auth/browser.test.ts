// @module-tag timing
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AuthApi } from "@usine/api/auth";
import { InstanceDirectory } from "@usine/core/instance";
import { ConfigProvider, Console, Context, Deferred, Effect, Fiber, Layer, Option } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { webRequest } from "../../../../tooling/test/http.mts";
import { securityMiddleware } from "../../src/security.ts";
import { ServerOrigin } from "../../src/deployment.ts";
import { browserPage, submitForm } from "../support/browser.ts";
import { authPageChecks } from "../support/auth-page.ts";
import { SignInCommand } from "../../src/cli.ts";
import { signIn } from "../../src/auth/cli.ts";
import { authenticatedRoutes } from "../../src/auth/http.ts";
import { GitHubUser } from "../../src/auth/model.ts";
import { alice, authFixture } from "./fixture.ts";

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
      yield* Layer.merge(authenticatedRoutes(services).routes, securityMiddleware(auth)).pipe(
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
      const page = yield* browserPage;
      const link = yield* auth.link;
      assert.notInclude(link, "://");
      yield* Effect.promise(() => page.goto(url));
      yield* Effect.promise(() => page.getByRole("textbox").fill(link));
      yield* submitForm(page, "Sign in", origin + AuthApi.endpoints.authorizeSignIn.path, 303);

      const destination = yield* Effect.promise(() => page.getByText(/port [0-9]+/u).innerText());
      const port = /port ([0-9]+)/u.exec(destination)?.[1];
      assert.ok(port);
      const returnTo = `http://127.0.0.1:${port}/return`;
      const wrong = yield* webRequest(returnTo + "?request=wrong&code=wrong");
      assert.equal(wrong.status, 400);

      // Keep a second copy of the approval form to replay after the first decision.
      const duplicate = yield* Effect.promise(() => page.context().newPage());
      yield* Effect.promise(() => duplicate.goto(url));
      const action = origin + AuthApi.endpoints.decide.path;
      const [complete] = yield* Effect.all(
        [
          Effect.promise(() => page.waitForResponse(returnTo + "**")),
          submitForm(page, decision === "deny" ? "Deny" : "Approve", action, 200),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(complete.status(), 200);
      const target = new URL(complete.url());
      assert.equal(target.searchParams.get("request"), new URL(url).searchParams.get("request"));
      yield* submitForm(duplicate, "Approve", action, 404);

      const styles = yield* Effect.promise(() => page.context().newPage());
      const checkPage = yield* authPageChecks(styles);
      const body = yield* Effect.promise(() => complete.text());
      yield* checkPage(
        new Response(body, { headers: complete.headers() }),
        decision === "deny" ? "denied" : "terminal is signed in",
        [],
      );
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
