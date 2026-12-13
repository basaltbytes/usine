// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Redacted, Schema, Layer } from "effect";
import { Base64, Base64Url } from "effect/encoding";
import { Headers } from "effect/http";
import {
  CallerClaims,
  CallerTokens,
  presentedToken,
  withoutCallerCredentials,
} from "../src/caller/caller.ts";
import {
  ATTACHMENT,
  NO_PROVIDERS,
  OTHER_ATTACHMENT,
  OTHER_REPOSITORY,
  OTHER_WORKER,
  REPOSITORY,
  WORKER,
  secret,
  settingsLayer,
} from "./fixtures.ts";

const tokens = <A, E>(effect: Effect.Effect<A, E, CallerTokens>) =>
  effect.pipe(Effect.provide(CallerTokens.layer.pipe(Layer.provide(settingsLayer(NO_PROVIDERS)))));

const claims = CallerClaims.make({
  attachment: ATTACHMENT,
  worker: WORKER,
  repository: REPOSITORY,
});

describe("CallerTokens", () => {
  it.effect("a token issued for an attachment verifies to the same Worker and repository", () =>
    tokens(
      Effect.gen(function* () {
        const callers = yield* CallerTokens;
        const token = yield* callers.issue(claims);
        const verifiedCaller = yield* callers.verify(token);
        assert.deepStrictEqual(verifiedCaller, claims);
        const callerToken = yield* callers.issue(claims);
        assert.strictEqual(
          Redacted.value(callerToken),
          Redacted.value(token),
          "a renewal must not change the token children already hold",
        );
      }),
    ),
  );

  it.effect(
    "a VM cannot rewrite its token to claim another attachment, Worker, or repository",
    () =>
      tokens(
        Effect.gen(function* () {
          const callers = yield* CallerTokens;
          const callerToken = yield* callers.issue(claims);
          const mac = Redacted.value(callerToken).split(".")[2];
          for (const forged of [
            CallerClaims.make({
              attachment: OTHER_ATTACHMENT,
              worker: WORKER,
              repository: REPOSITORY,
            }),
            CallerClaims.make({
              attachment: ATTACHMENT,
              worker: OTHER_WORKER,
              repository: REPOSITORY,
            }),
            CallerClaims.make({
              attachment: ATTACHMENT,
              worker: WORKER,
              repository: OTHER_REPOSITORY,
            }),
          ]) {
            const valueDecoded1 = yield* Schema.encodeEffect(Schema.fromJsonString(CallerClaims))(
              forged,
            );
            const payload = Base64Url.encode(valueDecoded1);
            const error = yield* Effect.flip(callers.verify(secret(`ugw1.${payload}.${mac}`)));
            assert.strictEqual(error.reason, "bad-signature");
          }
          const garbage = yield* Effect.flip(callers.verify(secret("ghp_notOurs")));
          assert.strictEqual(garbage.reason, "malformed");
        }),
      ),
  );

  it.effect("a token signed with another gateway's key is rejected", () =>
    Effect.gen(function* () {
      const foreign = yield* Effect.flatMap(CallerTokens, (callers) => callers.issue(claims)).pipe(
        Effect.provide(
          CallerTokens.layer.pipe(
            Layer.provide(settingsLayer(NO_PROVIDERS, "another-gateway-key-0123456789abcdef")),
          ),
        ),
      );
      const error = yield* tokens(
        Effect.flatMap(CallerTokens, (callers) => Effect.flip(callers.verify(foreign))),
      );
      assert.strictEqual(error.reason, "bad-signature");
    }),
  );

  it.effect(
    "a request to a host outside the gateway loses caller tokens but keeps other credentials",
    () =>
      tokens(
        Effect.gen(function* () {
          const callers = yield* CallerTokens;
          const callerToken = yield* callers.issue(claims);
          const caller = Redacted.value(callerToken);
          const strip = (input: Record<string, string>) =>
            Effect.map(callers.withoutCallerTokens(Headers.fromInput(input)), (headers) =>
              Object.fromEntries(Object.entries(headers)),
            );
          const currentHeaders = yield* strip({
            "x-usine-gateway-token": caller,
            authorization: `Bearer ${caller}`,
            "x-api-key": "registry-key",
            accept: "*/*",
          });
          assert.deepStrictEqual(currentHeaders, { "x-api-key": "registry-key", accept: "*/*" });
          const nextHeaders = yield* strip({
            authorization: `Basic ${Base64.encode(`x-access-token:${caller}`)}`,
            "x-api-key": caller,
          });
          assert.deepStrictEqual(nextHeaders, {});
          const updatedHeaders = yield* strip({ authorization: "Bearer npm_registryToken" });
          assert.deepStrictEqual(updatedHeaders, {
            authorization: "Bearer npm_registryToken",
          });
        }),
      ),
  );
});

describe("presentedToken", () => {
  const token = "ugw1.abc.def";
  const read = (input: Record<string, string>) =>
    Option.map(presentedToken(Headers.fromInput(input)), Redacted.value);

  it("finds the token wherever git, gh, Claude Code, and Codex put their credential", () => {
    assert.deepStrictEqual(read({ "x-usine-gateway-token": token }), Option.some(token));
    assert.deepStrictEqual(read({ authorization: `token ${token}` }), Option.some(token));
    assert.deepStrictEqual(read({ authorization: `Bearer ${token}` }), Option.some(token));
    assert.deepStrictEqual(
      read({ authorization: `Basic ${Base64.encode(`x-access-token:${token}`)}` }),
      Option.some(token),
    );
    assert.deepStrictEqual(read({ "x-api-key": token }), Option.some(token));
    assert.deepStrictEqual(read({ authorization: "Negotiate abc" }), Option.none());
    assert.deepStrictEqual(read({}), Option.none());
  });

  it("removes every caller credential before a request is forwarded", () => {
    const remaining = withoutCallerCredentials(
      Headers.fromInput({
        "x-usine-gateway-token": token,
        authorization: `Bearer ${token}`,
        "x-api-key": token,
        "proxy-authorization": `Basic ${token}`,
        accept: "application/json",
      }),
    );
    assert.deepStrictEqual({ ...remaining }, { accept: "application/json" });
  });
});
