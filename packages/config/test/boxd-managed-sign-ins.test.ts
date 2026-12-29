import { assert, describe, it } from "@effect/vitest";
import { BoxdSnapshotName, ProvisionerTimings } from "@usine/core/worker";
import { Effect, Option, Schema, SchemaIssue } from "effect";
import { BoxdProvisioner, UsineConfig } from "../src/factory.ts";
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

        // The gateway holds Anthropic's slot second, and doesn't hold Google's.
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
      llm_providers: [openai-responses, anthropic-messages]
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      isolated: false
      managed_sign_ins: true
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }
      egress: ["*.tailscale.com", accounts.google.com, api.anthropic.com]
`,
          )
          .pipe(Effect.flip);
        assert.include(
          gatewayBypass.message,
          "admitting api.anthropic.com, which the gateway serves at llm.gw.test",
        );
      }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("rejects managed_sign_ins: true when isolated is true at decode and construction", () =>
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
        assert.include(rejected.message, "provisioner.managed_sign_ins: true");
        assert.include(rejected.message, "provisioner.isolated: false");
        assert.include(rejected.message, "boxd isolated machines receive no sign-ins");
      }

      const defaulted = BoxdProvisioner.make({
        provider: "boxd",
        tokenEnv: BoxdProvisioner.fields.tokenEnv.make("BOXD_API_KEY"),
        endpoint: Option.none(),
        region: Option.none(),
        size: Option.none(),
        snapshot: BoxdSnapshotName.make("usine-attempt"),
        isolated: true,
        egress: Option.none(),
        tailnet: Option.none(),
        apiKeys: {},
        timings: ProvisionerTimings.make({}),
        reuse: Option.none(),
      });
      assert.isFalse(defaulted.managedSignIns);

      const invalidMake = yield* BoxdProvisioner.makeEffect({
        provider: "boxd",
        tokenEnv: BoxdProvisioner.fields.tokenEnv.make("BOXD_API_KEY"),
        endpoint: Option.none(),
        region: Option.none(),
        size: Option.none(),
        snapshot: BoxdSnapshotName.make("usine-attempt"),
        isolated: true,
        managedSignIns: true,
        egress: Option.none(),
        tailnet: Option.none(),
        apiKeys: {},
        timings: ProvisionerTimings.make({}),
        reuse: Option.none(),
      }).pipe(Effect.flip);
      assert.include(
        SchemaIssue.makeFormatterDefault()(invalidMake),
        "boxd isolated machines receive no sign-ins",
      );
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("reports actionable SSH worker conflict messages for tailnet, gateway, and Boat", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const cases: ReadonlyArray<readonly [string, string]> = [
        [
          `  - name: fixed-tailnet
    kind: ssh
    destination: usine@100.64.0.3
    root: /home/usine/.usine
    tailnet: { gateway_address: 100.64.0.2 }`,
          'SSH worker "fixed-tailnet" sets tailnet without a gateway',
        ],
        [
          `  - name: prov-tailnet
    kind: ssh
    root: /home/boxd/.usine
    gateway: { domain: gw.test, destination: gateway, admin_token_env: GW_TOKEN }
    tailnet: { gateway_address: 100.64.0.2 }
    provisioner: { provider: boxd, token_env: BOXD_API_KEY, snapshot: usine-attempt }`,
          'SSH worker "prov-tailnet" sets tailnet with a provisioner; worker-level tailnet requires a long-lived destination',
        ],
        [
          `  - name: boxd-no-tailnet
    kind: ssh
    root: /home/boxd/.usine
    gateway: { domain: gw.test, destination: gateway, admin_token_env: GW_TOKEN }
    provisioner: { provider: boxd, token_env: BOXD_API_KEY, snapshot: usine-attempt }`,
          'SSH worker "boxd-no-tailnet" needs provisioner.tailnet to use a boxd gateway',
        ],
        [
          `  - name: boxd-no-gateway
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }`,
          'SSH worker "boxd-no-gateway" sets provisioner.tailnet without a gateway',
        ],
        [
          `  - name: boxd-github-egress
    kind: ssh
    root: /home/boxd/.usine
    gateway: { domain: gw.test, destination: gateway, admin_token_env: GW_TOKEN }
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }
      egress: ["*.tailscale.com", github.com]`,
          'SSH worker "boxd-github-egress" has provisioner.egress admitting github.com, which the gateway serves at git.gw.test; remove it so attempts reach it only through the gateway',
        ],
        [
          `  - name: boat-no-gateway
    kind: ssh
    identity_file: ~/.ssh/usine_boat
    root: /home/user/.usine
    provisioner:
      provider: boat
      token_env: BOAT_API_KEY
      tailnet: { gateway_address: 100.64.0.2, client_id_env: TS_ID, client_secret_env: TS_SECRET }`,
          'SSH worker "boat-no-gateway" sets provisioner.tailnet without a gateway',
        ],
        [
          `  - name: boat-no-key
    kind: ssh
    root: /home/user/.usine
    provisioner: { provider: boat, token_env: BOAT_API_KEY }`,
          'SSH worker "boat-no-key" has a Boat provisioner and needs identity_file, whose .pub file usine adds to each sandbox',
        ],
      ];
      for (const [workerYaml, expected] of cases) {
        const failure = yield* parser
          .parseUsineYaml(
            InstancePath.make("usine.yaml"),
            `version: 1\nrepos: []\nworkers:\n${workerYaml}\n`,
          )
          .pipe(Effect.flip);
        assert.include(failure.message, expected);
      }
    }).pipe(Effect.provide(testParserLayer)),
  );
});
