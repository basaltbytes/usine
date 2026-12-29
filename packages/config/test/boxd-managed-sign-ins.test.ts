import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { UsineConfig } from "../src/factory.ts";
import { InstancePath } from "../src/file.ts";
import { ConfigParser } from "../src/parser.ts";
import { testParserLayer } from "./support/streams.ts";

describe("boxd managed sign-ins configuration", () => {
  it.effect(
    "accepts managed_sign_ins: true with isolated: false and enforces gateway egress boundaries",
    () =>
      Effect.gen(function* () {
        const parser = yield* ConfigParser;
        const managedSignIns = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          `version: 1
repos: []
workers:
  - name: boxd-managed
    kind: ssh
    root: /home/boxd/.usine
    gateway:
      domain: gw.test
      destination: gateway
      admin_token_env: GW_TOKEN
      llm_providers: [anthropic-messages]
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      isolated: false
      managed_sign_ins: true
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }
      egress:
        - "*.tailscale.com"
        - chatgpt.com
        - auth.openai.com
        - daily-cloudcode-pa.googleapis.com
        - cloudcode-pa.googleapis.com
        - oauth2.googleapis.com
        - accounts.google.com
`,
        );
        const managedWorker = managedSignIns.workers[0];
        assert(managedWorker?.kind === "ssh" && Option.isSome(managedWorker.provisioner));
        assert(managedWorker.provisioner.value.provider === "boxd");
        assert.isFalse(managedWorker.provisioner.value.isolated);
        assert.isTrue(managedWorker.provisioner.value.managedSignIns);
        const encoded = yield* Schema.encodeEffect(UsineConfig)(managedSignIns);
        const decoded = yield* Schema.decodeEffect(UsineConfig)(encoded);
        assert.deepStrictEqual(decoded, managedSignIns);

        const gatewayBypass = yield* parser
          .parseUsineYaml(
            InstancePath.make("usine.yaml"),
            `version: 1
repos: []
workers:
  - name: boxd-managed
    kind: ssh
    root: /home/boxd/.usine
    gateway:
      domain: gw.test
      destination: gateway
      admin_token_env: GW_TOKEN
      llm_providers: [anthropic-messages]
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      isolated: false
      managed_sign_ins: true
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }
      egress: ["*.tailscale.com", api.anthropic.com, chatgpt.com]
`,
          )
          .pipe(Effect.flip);
        assert.include(
          gatewayBypass.message,
          "admitting api.anthropic.com, which the gateway serves at llm.gw.test",
        );
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects managed_sign_ins: true when isolated is true or defaulted to true", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      for (const isolatedLine of ["", "      isolated: true\n"]) {
        const rejected = yield* parser
          .parseUsineYaml(
            InstancePath.make("usine.yaml"),
            `version: 1
repos: []
workers:
  - name: boxd-isolated
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
${isolatedLine}      managed_sign_ins: true
`,
          )
          .pipe(Effect.flip);
        assert.include(rejected.message, "managed_sign_ins: true with isolated: true");
        assert.include(rejected.message, "isolated: false");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );
});
