// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Layer, Logger, Option, Redacted, Ref, Schedule, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { jsonKey } from "@usine/core/json-key";
import { anthropic, GatewaySlot, ModelProviderId, openai } from "@usine/core/agent/provider";
import {
  LoginSecret,
  ProviderCredentialError,
  type ProviderCredential,
  providerEntry,
} from "@usine/gateway/credentials";
import { ProviderStatus } from "@usine/api/providers";
import { ProviderLogins } from "../src/providers/control.ts";
import { ProviderLoginRunner, loginPrompt } from "../src/providers/runner.ts";
import { ProviderTargets } from "../src/providers/targets.ts";
import { authenticatedRoutes } from "../src/auth/http.ts";
import { authFixture, localSecret } from "./auth/fixture.ts";

it.effect("returns only allowlisted authorization prompts from terminal output", () =>
  Effect.sync(() => {
    assert.deepEqual(
      Option.getOrNull(
        loginPrompt("chatgpt", "https://auth.openai.com/codex/device\nABCD-EFGH\nsecret=private"),
      ),
      { url: "https://auth.openai.com/codex/device", code: "ABCD-EFGH" },
    );
    assert.isTrue(Option.isNone(loginPrompt("chatgpt", "https://evil.example\nABCD-EFGH")));
    assert.isTrue(Option.isNone(loginPrompt("chatgpt", "https://auth.openai.com/codex/device")));
    assert.isTrue(
      Option.isNone(loginPrompt("claude", "https://claude.com/cai/oauth/authorize?state=part")),
    );
    assert.deepEqual(
      Option.getOrNull(
        loginPrompt("claude", "https://claude.com/cai/oauth/authorize?state=complete\n"),
      ),
      { url: "https://claude.com/cai/oauth/authorize?state=complete", code: null },
    );
    // Claude Code 2.1.332 prints the claude.ai address inside a terminal hyperlink.
    assert.deepEqual(
      Option.getOrNull(
        loginPrompt(
          "claude",
          "\x1b]8;id=1;https://claude.ai/oauth/authorize?code=true&state=complete\x07link\x1b]8;;\x07\n",
        ),
      ),
      { url: "https://claude.ai/oauth/authorize?code=true&state=complete", code: null },
    );
    assert.isTrue(
      Option.isNone(loginPrompt("claude", "https://claude.ai.evil.example/oauth/authorize?a=b\n")),
    );
  }),
);

it.live(
  "keeps credentials out of operator responses and logs, and cancels or fails without replacing a login",
  () => {
    const lines: string[] = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const outcome = yield* Deferred.make<LoginSecret, ProviderCredentialError>();
        const listed = [anthropic, openai].map((provider) => ({
          provider: provider.slot,
          ...providerEntry(provider),
          credential: null,
          expiresAt: null,
          lastRefresh: null,
        }));
        // A provider that the destination lists without an API key, as a gateway's catalog can.
        const keyless = {
          provider: GatewaySlot.make("keyless-messages"),
          id: ModelProviderId.make("keyless"),
          label: "Keyless",
          accepts: { apiKey: false, login: null },
          mark: null,
          credential: null,
          expiresAt: null,
          lastRefresh: null,
        };
        const providers = [...listed, keyless];
        const saved = yield* Ref.make<readonly ProviderCredential[]>([]);
        const layer = ProviderLogins.layer.pipe(
          Layer.provide([
            Layer.succeed(ProviderLoginRunner, {
              start: (provider) =>
                Effect.succeed({
                  prompt: Effect.succeed({
                    url: "https://auth.openai.com/codex/device",
                    code: "ABCD-EFGH",
                  }),
                  result:
                    provider === "claude"
                      ? Effect.fail(ProviderCredentialError.make({ message: "Login refused." }))
                      : Deferred.await(outcome),
                  submit: () => Effect.void,
                }),
            }),
            Layer.succeed(ProviderTargets, {
              list: Effect.succeed([{ target: "local", label: "Local harnesses", providers }]),
              get: (target) => Effect.succeed({ target, label: "Local harnesses", providers }),
              providers: () => Effect.succeed({ label: "Local harnesses", providers }),
              replace: (_target, credential) => Ref.update(saved, (all) => [...all, credential]),
              disconnect: () => Effect.void,
            }),
          ]),
          Layer.provide([NodeServices.layer, NodeCrypto.layer]),
        );
        const context = yield* Layer.build(layer);
        const logins = yield* ProviderLogins.pipe(Effect.provideContext(context));
        const statusOf = (loginId: string) =>
          Effect.map(
            logins.status,
            (status) => status.logins.find(({ id }) => id === loginId)?.state.status,
          );
        const finalStatus = (loginId: string) =>
          statusOf(loginId).pipe(
            Effect.repeat({
              while: (status) => status === "starting" || status === "authorizing",
              schedule: Schedule.spaced("10 millis").pipe(
                Schedule.upTo({ duration: "20 seconds" }),
              ),
            }),
          );
        const failed = yield* logins.begin("local", "claude");
        const failedStatus = yield* finalStatus(failed.id);
        assert.equal(failedStatus, "failed");
        const cancelled = yield* logins.begin("local", "chatgpt");
        yield* logins.cancel(cancelled.id);
        const cancelledStatus = yield* statusOf(cancelled.id);
        assert.equal(cancelledStatus, "cancelled");
        const afterCancel = yield* Ref.get(saved);
        assert.lengthOf(afterCancel, 0);
        const connected = yield* logins.begin("local", "chatgpt");
        yield* Deferred.succeed(
          outcome,
          LoginSecret.make({
            login: "chatgpt",
            secret: Redacted.make("private-access-and-refresh-tokens"),
          }),
        );
        const connectedStatus = yield* finalStatus(connected.id);
        assert.equal(connectedStatus, "connected");
        const afterConnect = yield* Ref.get(saved);
        assert.lengthOf(afterConnect, 1);
        const keyRefused = yield* logins
          .apiKey("local", keyless.id, Redacted.make("private-keyless-key"))
          .pipe(Effect.flip);
        assert.equal(keyRefused.message, "Keyless doesn't take an API key on this destination.");
        const afterRefusal = yield* Ref.get(saved);
        assert.lengthOf(afterRefusal, 1);
        const services = yield* authFixture();
        const { routes } = authenticatedRoutes(services);
        const app = HttpRouter.toWebHandler(
          routes.pipe(HttpRouter.provideRequest(Layer.succeed(ProviderLogins, logins))),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request("http://localhost/api/providers", {
              headers: { authorization: `Bearer ${localSecret}` },
            }),
          ),
        );
        const body = yield* Effect.promise(() => response.text());
        assert.equal(response.status, 200);
        yield* Schema.decodeEffect(Schema.fromJsonString(ProviderStatus))(body);
        assert.notInclude(body + lines.join("\n"), "private-access-and-refresh-tokens");
        assert.notInclude(body, "ABCD-EFGH");
      }),
    ).pipe(
      Effect.provide([
        NodeServices.layer,
        Logger.layer([
          Logger.make(({ message }) => {
            lines.push(jsonKey(message));
          }),
        ]),
      ]),
    );
  },
  { timeout: 30_000 },
);
