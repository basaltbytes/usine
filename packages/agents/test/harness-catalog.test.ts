import { assert, describe, it } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool, PoolDescriptor } from "@usine/core/agent/pool";
import {
  anthropic,
  ApiKeyCredential,
  CredentialUpstream,
  GatewaySlot,
  GatewayVariable,
  HeaderName,
  KeyHeader,
  ModelProvider,
  ModelProviderId,
  modelProviders,
  openai,
  opencodeGo,
  ProviderProtocol,
  RoutePattern,
  WireProtocol,
} from "@usine/core/agent/provider";
import { Array as Arr, Effect, Option, Result, Schema, SchemaIssue } from "effect";
import {
  apiKeys,
  CapabilityProfile,
  catalog,
  HarnessCatalog,
  HarnessCredential,
  HarnessDescriptor,
  HarnessPool,
  WorkerRequirements,
  workerImageInputs,
} from "../src/harness/catalog.ts";
import { CODEX_CLI_VERSION, codex } from "../src/harness/codex/descriptor.ts";
import { type CredentialWiring, SlotVariable } from "../src/harness/harness.ts";
import { opencode } from "../src/harness/opencode/descriptor.ts";
import { pi } from "../src/harness/pi/descriptor.ts";
// Generated image inputs are checked against the source descriptors.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";

describe("harness catalog", () => {
  it("admits a new ID by registration while refusing unregistered and malformed IDs", () => {
    const added = HarnessDescriptor.make({
      ...pi,
      id: Harness.make("new-harness"),
      label: "New harness",
    });
    const extended = HarnessCatalog.make({ descriptors: [...catalog.descriptors, added] });
    const decode = Schema.decodeOption(extended.harness);
    Schema.decodeOption(catalog.harness)(added.id).pipe(Option.isNone, assert);
    assert.deepStrictEqual(decode(added.id), Option.some(added.id));
    assert.deepStrictEqual(extended.get(added.id), Option.some(added));
    decode("unknown").pipe(Option.isNone, assert);
    decode("not a harness ID").pipe(Option.isNone, assert);
    extended.get(Harness.make("unknown")).pipe(Option.isNone, assert);
  });

  it("lists each declared pool once and refuses a pool ID with two definitions", () => {
    const testPlan = PoolDescriptor.make({
      id: BillingPool.make("testPlan"),
      label: "Test plan",
      billing: "plan",
      windows: "separately",
    });
    const declaring = (id: string, pool: PoolDescriptor) =>
      HarnessDescriptor.make({
        ...pi,
        id: Harness.make(id),
        pools: [...pi.pools, HarnessPool.make({ pool, routes: [] })],
      });
    const extended = HarnessCatalog.make({
      descriptors: [
        ...catalog.descriptors,
        declaring("first-harness", testPlan),
        declaring("second-harness", testPlan),
      ],
    });
    assert.deepStrictEqual(extended.pools, [...catalog.pools, testPlan]);
    // Claude Code reports its five-hour and weekly windows one at a time; Codex reports both.
    assert.deepStrictEqual(
      catalog.pools.map(({ id, billing, windows }) => ({ id, billing, windows })),
      [
        { id: "apiKeys", billing: "metered", windows: "none" },
        { id: "claudePlan", billing: "plan", windows: "separately" },
        { id: "chatgptPlan", billing: "plan", windows: "together" },
        { id: "antigravityPlan", billing: "plan", windows: "none" },
      ],
    );
    const relabelled = PoolDescriptor.make({ ...testPlan, label: "Another plan" });
    HarnessCatalog.makeOption({
      descriptors: [declaring("first-harness", testPlan), declaring("other", relabelled)],
    }).pipe(Option.isNone, assert);
    assert(
      Option.isNone(
        HarnessDescriptor.makeOption({
          ...pi,
          pools: [...pi.pools, HarnessPool.make({ pool: testPlan, routes: ["gateway-api-key"] })],
        }),
      ),
      "a route determines one pool",
    );
    assert(
      Option.isNone(
        HarnessDescriptor.makeOption({
          ...pi,
          pools: [
            ...pi.pools,
            HarnessPool.make({ pool: testPlan, routes: [] }),
            HarnessPool.make({ pool: testPlan, routes: [] }),
          ],
        }),
      ),
      "a descriptor lists each pool once",
    );
    for (const windows of ["together", "separately"] as const)
      assert(
        Option.isNone(PoolDescriptor.makeOption({ ...apiKeys, windows })),
        "a metered pool has no plan windows",
      );
  });

  it("rejects duplicate IDs so registration and lookup cannot disagree", () => {
    HarnessCatalog.makeOption({ descriptors: [pi, pi] }).pipe(Option.isNone, assert);
  });

  it("adds worker packages and tag versions by registration, excluding bundled harnesses", () => {
    const added = HarnessDescriptor.make({
      ...pi,
      id: Harness.make("new-harness"),
      worker: WorkerRequirements.make({
        ...pi.worker,
        install: [
          { name: "new-harness", version: "1.2.3" },
          { name: "its-helper", version: "4.5.6" },
        ],
      }),
    });
    const inputs = workerImageInputs(catalog, "orchestrator");
    assert.deepStrictEqual(workerImageInputs(HarnessCatalog.make({ descriptors: [pi] }), "local"), {
      npmPackages: [],
      launcherPackages: [],
      binaryPackages: [],
      tag: "",
    });
    assert.deepStrictEqual(
      workerImageInputs(
        HarnessCatalog.make({ descriptors: [...catalog.descriptors, added] }),
        "orchestrator",
      ),
      {
        npmPackages: [...inputs.npmPackages, "new-harness@1.2.3", "its-helper@4.5.6"],
        launcherPackages: [],
        binaryPackages: inputs.binaryPackages,
        tag: `${inputs.tag}-new-harness-1.2.3-4.5.6`,
      },
    );
  });

  it("installs a launcher into its own prefix only where its harness runs", () => {
    const launcher = HarnessDescriptor.make({
      ...pi,
      id: Harness.make("launched"),
      capabilities: [CapabilityProfile.make({ ...pi.capabilities[0], placements: ["container"] })],
      worker: WorkerRequirements.make({
        ...pi.worker,
        install: [{ name: "launched", version: "1.0.0", method: "launcher" }],
      }),
    });
    const source = HarnessCatalog.make({ descriptors: [codex, launcher] });
    assert.deepStrictEqual(workerImageInputs(source, "container"), {
      npmPackages: [`@openai/codex@${CODEX_CLI_VERSION}`],
      launcherPackages: ["launched@1.0.0"],
      binaryPackages: [],
      tag: `codex-${CODEX_CLI_VERSION}-launched-1.0.0`,
    });
    assert.deepStrictEqual(workerImageInputs(source, "sandbox"), {
      npmPackages: [`@openai/codex@${CODEX_CLI_VERSION}`],
      launcherPackages: [],
      binaryPackages: [],
      tag: `codex-${CODEX_CLI_VERSION}`,
    });
  });

  it("rejects credential file recipes without an attempt home and unsupported Cloudflare files", () => {
    assert(Option.isSome(codex.worker.credential));
    const credential = codex.worker.credential.value;
    HarnessCredential.makeOption({ ...credential, home: Option.none() }).pipe(
      Option.isNone,
      assert,
    );
    HarnessCredential.makeOption({ ...credential, cloudflare: credential.gateway }).pipe(
      Option.isNone,
      assert,
    );
  });

  it("points Codex at the provider's model catalog only through a gateway subscription", () => {
    assert(Option.isSome(codex.worker.credential));
    const credential = codex.worker.credential.value;
    const catalogLine = 'model_catalog_url = "http://slot/v1/models"';
    const config = (wiring: CredentialWiring) =>
      wiring
        .render("http://slot/v1", "/attempt/codex")
        .files.filter(([path]) => path === "/attempt/codex/config.toml")
        .map(([, contents]) => contents)
        .join("");
    const subscription = config(credential.gatewayWiring(Option.some("subscription")));
    assert.include(subscription, 'model_provider = "usine-gateway"');
    assert.include(subscription, catalogLine);
    for (const wiring of [
      credential.gatewayWiring(Option.some("api-key")),
      credential.gatewayWiring(Option.none()),
      credential.apiKey,
    ]) {
      const contents = config(wiring);
      assert.include(contents, "model_provider = ");
      assert.notInclude(contents, "model_catalog_url");
    }
    assert.deepStrictEqual(credential.cloudflare.render("http://slot/v1", "").files, []);
  });

  it("accepts an empty slot path or one of plain segments, and rejects any other", () => {
    assert(Option.isSome(codex.worker.credential));
    const credential = codex.worker.credential.value;
    for (const slotPath of ["/v1", "", "/api/v1beta"])
      assert(
        Option.isSome(HarnessCredential.makeOption({ ...credential, slotPath })),
        `accepts ${slotPath}`,
      );
    for (const slotPath of ["v1", "/v1/", "//v1", "/..", "openai-responses/v1"])
      assert(
        Option.isNone(HarnessCredential.makeOption({ ...credential, slotPath })),
        `rejects ${slotPath}`,
      );
  });

  it.effect(
    "gives the API-key wiring the upstream that a provider's protocols share, and refuses the api-key route outside a sandbox when they have different ones",
    () =>
      Effect.gen(function* () {
        const protocol = (name: string, upstream: string, route: string) =>
          ProviderProtocol.make({
            protocol: WireProtocol.make(name),
            upstream: CredentialUpstream.make(upstream),
            routes: [RoutePattern.make(route)],
            key: KeyHeader.make({ header: HeaderName.make("authorization"), scheme: "bearer" }),
          });
        const planAt = (messages: string) =>
          ModelProvider.make({
            id: ModelProviderId.make("test-plan"),
            slot: GatewaySlot.make("test-plan"),
            label: "Test plan",
            protocols: [
              protocol("openai-chat-completions", "https://plan.test", "/v1/chat/completions"),
              protocol("anthropic-messages", messages, "/v1/messages"),
            ],
            credentials: [
              ApiKeyCredential.make({ variable: GatewayVariable.make("TEST_PLAN_API_KEY") }),
            ],
          });
        const offering = (provider: ModelProvider, placements: CapabilityProfile["placements"]) =>
          HarnessDescriptor.makeEffect({
            ...codex,
            id: Harness.make("plan-client"),
            providers: [provider],
            capabilities: Arr.map(codex.capabilities, (profile) =>
              profile.placements.includes("computer")
                ? profile
                : CapabilityProfile.make({ ...profile, placements }),
            ),
            pools: [HarnessPool.make({ pool: apiKeys, routes: ["gateway-api-key"] })],
          });
        const shared = planAt("https://plan.test");
        const split = planAt("https://plan.test/anthropic");
        const onMachines = yield* offering(shared, ["ssh", "container"]);
        assert(Option.isSome(onMachines.worker.credential));
        assert.strictEqual(
          onMachines.worker.credential.value.apiKeyBaseUrl(shared),
          "https://plan.test/v1",
        );
        const refused = yield* Effect.flip(offering(split, ["ssh", "sandbox"]));
        assert.include(
          SchemaIssue.makeFormatterDefault()(refused),
          "The api-key route outside a sandbox can't reach Test plan",
        );
        const inSandbox = yield* offering(split, ["sandbox"]);
        assert.deepStrictEqual(inSandbox.providers, [split]);
      }),
  );

  it.effect(
    "reaches a gateway-only provider through the gateway's slot, and an attempt API key only the others'",
    () =>
      Effect.gen(function* () {
        assert(Option.isSome(codex.worker.credential));
        const credential = codex.worker.credential.value;
        const split = ModelProvider.make({
          id: ModelProviderId.make("test-plan"),
          slot: GatewaySlot.make("test-plan"),
          label: "Test plan",
          protocols: [
            ProviderProtocol.make({
              protocol: WireProtocol.make("openai-chat-completions"),
              upstream: CredentialUpstream.make("https://plan.test/openai/v1"),
              routes: [RoutePattern.make("/chat/completions")],
              key: KeyHeader.make({ header: HeaderName.make("authorization"), scheme: "bearer" }),
            }),
            ProviderProtocol.make({
              protocol: WireProtocol.make("anthropic-messages"),
              upstream: CredentialUpstream.make("https://plan.test/anthropic/v1"),
              routes: [RoutePattern.make("/messages")],
              key: KeyHeader.make({ header: HeaderName.make("x-api-key"), scheme: "none" }),
            }),
          ],
          credentials: [
            ApiKeyCredential.make({ variable: GatewayVariable.make("TEST_PLAN_API_KEY") }),
          ],
        });
        const describing = (
          gatewayOnly: ReadonlyArray<string>,
          slots: Readonly<Record<string, string>>,
        ) =>
          HarnessDescriptor.makeEffect({
            ...codex,
            id: Harness.make("plan-client"),
            providers: [openai, split],
            gatewayOnly: gatewayOnly.map((id) => ModelProviderId.make(id)),
            worker: WorkerRequirements.make({
              ...codex.worker,
              credential: Option.some(
                HarnessCredential.make({
                  ...credential,
                  slots: Object.fromEntries(
                    Object.entries(slots).map(([id, variable]) => [
                      ModelProviderId.make(id),
                      SlotVariable.make({ variable, path: id === "openai" ? "/v1" : "" }),
                    ]),
                  ),
                }),
              ),
            }),
          });
        const described = yield* describing(["test-plan"], {
          openai: "OPENAI_SLOT_URL",
          "test-plan": "PLAN_SLOT_URL",
        });
        assert.deepStrictEqual(described.apiKeyProviders, [openai]);
        assert(Option.isSome(described.worker.credential));
        const slotUrl = (provider: ModelProvider, path: string) =>
          `http://llm.gw.test/${provider.slot}${path}`;
        assert.deepStrictEqual(
          described.worker.credential.value.slotEnvironment([split], slotUrl),
          {
            PLAN_SLOT_URL: "http://llm.gw.test/test-plan",
          },
        );
        assert.deepStrictEqual(
          described.worker.credential.value.slotEnvironment([openai, split], slotUrl),
          {
            OPENAI_SLOT_URL: "http://llm.gw.test/openai-responses/v1",
            PLAN_SLOT_URL: "http://llm.gw.test/test-plan",
          },
        );
        const extended = HarnessCatalog.make({ descriptors: [...catalog.descriptors, described] });
        assert.deepStrictEqual(
          extended.environmentFor(codex.id, { PLAN_SLOT_URL: "stale", PATH: "/bin" }),
          { PATH: "/bin" },
        );
        assert.deepStrictEqual(
          extended.environmentFor(described.id, { PLAN_SLOT_URL: "kept", PATH: "/bin" }),
          { PLAN_SLOT_URL: "kept", PATH: "/bin" },
        );
        const format = SchemaIssue.makeFormatterDefault();
        const refusals = yield* Effect.forEach(
          [
            describing([], {}),
            describing(["test-plan", "other-plan"], {}),
            describing(["test-plan"], { "other-plan": "OTHER_URL" }),
          ],
          (described) => Effect.map(Effect.flip(described), format),
        );
        const unknown =
          "The provider other-plan that the descriptor names isn't one of the harness's providers";
        assert.include(refusals[0], "The api-key route outside a sandbox can't reach Test plan");
        assert.include(refusals[1], unknown);
        assert.include(refusals[2], unknown);
      }),
  );

  it("gives a harness the Gateway's credential of the first provider it lists that the Gateway holds", () => {
    const claude = Harness.make("claude");
    const codexId = Harness.make("codex");
    const [anthropicSlot, openaiSlot] = [anthropic.slot, openai.slot];
    assert.isTrue(catalog.gatewayHolds(claude, [anthropicSlot]));
    assert.isTrue(catalog.gatewayHolds(codexId, [anthropicSlot, openaiSlot]));
    assert.isFalse(catalog.gatewayHolds(claude, [openaiSlot]));
    assert.isFalse(catalog.gatewayHolds(claude, []));
    // Pi workers use only the host login, and an unknown harness has no descriptor.
    assert.isFalse(catalog.gatewayHolds(pi.id, [anthropicSlot, openaiSlot]));
    assert.isFalse(catalog.gatewayHolds(Harness.make("unknown"), [anthropicSlot]));
    const both = HarnessDescriptor.make({
      ...codex,
      id: Harness.make("both-providers"),
      providers: [openai, anthropic],
    });
    const extended = HarnessCatalog.make({ descriptors: [...catalog.descriptors, both] });
    assert.deepStrictEqual(
      extended.gatewayProvider(both.id, [anthropicSlot, openaiSlot]),
      Option.some(openai),
    );
    assert.deepStrictEqual(
      extended.gatewayProvider(both.id, [anthropicSlot]),
      Option.some(anthropic),
    );
  });

  it("chooses the provider of a brain's model, in the descriptor's notation, and the Gateway's slot of it", () => {
    const brain = (harness: string, model: string) =>
      BrainSpec.make({
        harness: Harness.make(harness),
        model: ModelId.make(model),
        options: { effort: Effort.make("low") },
      });
    const held = [openai.slot, opencodeGo.slot];
    assert.deepStrictEqual(
      catalog.modelProvider(brain("opencode", "opencode-go/glm-5.3")),
      Option.some(opencodeGo),
    );
    assert.deepStrictEqual(
      catalog.modelProvider(brain("opencode", "gpt-test")),
      Option.some(openai),
    );
    // An unknown prefix names no provider, and the harness refuses it at launch.
    assert.isTrue(Option.isNone(catalog.modelProvider(brain("opencode", "anthropic/claude"))));
    // A harness in the `model` notation reads a slash as part of the model ID.
    assert.deepStrictEqual(
      catalog.modelProvider(brain("codex", "vendor/gpt")),
      Option.some(openai),
    );
    // Pi workers use only the host login.
    assert.isTrue(Option.isNone(catalog.modelProvider(brain("pi", "anthropic/claude"))));
    assert.deepStrictEqual(
      catalog.modelGatewayProvider(brain("opencode", "opencode-go/glm-5.3"), held),
      Option.some(opencodeGo),
    );
    assert.deepStrictEqual(
      catalog.modelGatewayProvider(brain("opencode", "gpt-test"), held),
      Option.some(openai),
    );
    assert.isTrue(
      Option.isNone(catalog.modelGatewayProvider(brain("opencode", "gpt-test"), [opencodeGo.slot])),
    );
    const go = opencode.providerOf(ModelId.make("opencode-go/vendor/model"));
    assert(Result.isSuccess(go));
    assert.deepStrictEqual([go.success.provider, go.success.model], [opencodeGo, "vendor/model"]);
    assert.isTrue(opencode.reaches(opencodeGo, "ssh", "gateway-api-key"));
    assert.isTrue(opencode.reaches(opencodeGo, "sandbox", "api-key"));
    assert.isFalse(opencode.reaches(opencodeGo, "ssh", "api-key"));
    assert.isTrue(opencode.reaches(openai, "ssh", "api-key"));
  });

  it("gives a machine's session no provisioner key of a provider that only the Gateway reaches", () => {
    const brain = (model: string) =>
      BrainSpec.make({
        harness: Harness.make("opencode"),
        model: ModelId.make(model),
        options: { effort: Effort.make("low") },
      });
    const goModel = brain("opencode-go/glm-5.3");
    const keyed = {
      llmProviders: [],
      provisioned: Option.some({
        apiKeys: { [openai.id]: "OPENAI_KEY", [opencodeGo.id]: "GO_KEY" },
        managedSignIns: false,
      }),
    };
    assert.deepStrictEqual(catalog.provisionedKeyProvider(goModel, keyed), Option.none());
    assert.deepStrictEqual(
      catalog.provisionedKeyProvider(brain("gpt-test"), keyed),
      Option.some(openai),
    );
    assert.strictEqual(
      catalog.machineRoute(goModel, { ...keyed, llmProviders: [opencodeGo.slot] }),
      "gateway",
    );
  });

  it("declares the providers that the gateway serves, once each, and refuses two definitions of one", () => {
    assert.deepStrictEqual(catalog.providers, modelProviders);
    const keyOnly = ModelProvider.make({
      ...openai,
      credentials: [ApiKeyCredential.make({ variable: GatewayVariable.make("OPENAI_API_KEY") })],
    });
    const declaring = (id: string, provider: ModelProvider) =>
      HarnessDescriptor.make({
        ...codex,
        id: Harness.make(id),
        providers: [provider],
        pools: [HarnessPool.make({ pool: apiKeys, routes: ["gateway-api-key"] })],
      });
    assert(
      Option.isNone(
        HarnessCatalog.makeOption({
          descriptors: [...catalog.descriptors, declaring("key-only", keyOnly)],
        }),
      ),
      "a provider ID has one definition",
    );
    assert(
      Option.isNone(HarnessDescriptor.makeOption({ ...codex, providers: [keyOnly] })),
      "a subscription pool needs a provider that accepts a subscription",
    );
    assert(
      Option.isNone(HarnessDescriptor.makeOption({ ...codex, providers: [] })),
      "credential wiring needs a provider",
    );
  });

  it("generates both Dockerfiles, cloud-init, and the published image tag from the descriptors", () => {
    const read = (path: string) =>
      readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    for (const [file, placement] of [
      ["infra/worker-image/Dockerfile", "container"],
      ["packages/cloudflare/image/Dockerfile", "sandbox"],
    ] as const) {
      const inputs = workerImageInputs(catalog, placement);
      const dockerfile = read(file);
      assert.include(dockerfile, `ARG HARNESS_PACKAGES="${inputs.npmPackages.join(" ")}"`);
      assert.match(dockerfile, /^RUN npm install -g .*\$\{HARNESS_PACKAGES\}/mu);
      if (inputs.launcherPackages.length === 0)
        assert.notInclude(dockerfile, "ARG HARNESS_LAUNCHERS=");
      else {
        assert.include(dockerfile, `ARG HARNESS_LAUNCHERS="${inputs.launcherPackages.join(" ")}"`);
        // A global install would get every optional platform package of a launcher.
        assert.match(
          dockerfile,
          /^\s+npm install --prefix (\S+) --omit=optional \$\{HARNESS_LAUNCHERS\} \\$/mu,
        );
        assert.notMatch(dockerfile, /npm install -g[^\n]*HARNESS_LAUNCHERS/u);
      }
    }
    // The sandbox image runs no harness without a sandbox placement.
    assert.notInclude(read("packages/cloudflare/image/Dockerfile"), "@opencode/cli");
    const ssh = workerImageInputs(catalog, "ssh");
    const cloudInit = read("infra/hetzner/cloud-init.yaml");
    assert.match(cloudInit, /^\s+npm install -g pnpm@\S+ /mu);
    assert.strictEqual(
      /^\s+npm install -g pnpm@\S+ (.*)$/mu.exec(cloudInit)?.[1],
      ssh.npmPackages.join(" "),
    );
    assert.strictEqual(
      /^\s+launchers="(.*)"$/mu.exec(cloudInit)?.[1],
      ssh.launcherPackages.join(" "),
    );
    assert.match(cloudInit, /^\s+npm install --prefix (\S+) --omit=optional \$launchers$/mu);
    // The generator appends the digest of the image's files to the harness versions.
    const { tag } = workerImageInputs(catalog, "container");
    const generated = read("infra/worker-image/tag.txt");
    assert.strictEqual(generated.slice(0, tag.length), tag);
    assert.match(generated.slice(tag.length), /^-[0-9a-f]{12}\n$/u);
  });
});
