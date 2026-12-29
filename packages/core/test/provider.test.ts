import { assert, describe, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import {
  anthropic,
  ApiKeyCredential,
  CredentialUpstream,
  GatewaySlot,
  GatewayVariable,
  google,
  HeaderName,
  KeyHeader,
  ModelProvider,
  ModelProviderCatalog,
  ModelProviderId,
  modelProviders,
  openai,
  opencodeGo,
  ProviderProtocol,
  RoutePattern,
  selectProvider,
  SubscriptionCredential,
  upstreamSearch,
  WireProtocol,
} from "../src/agent/provider/catalog.ts";
import { GATEWAY_TOKEN_HEADER } from "../src/worker.ts";

/** Returns the protocol of the test plan that serves `route` and `others`. */
const serving = (protocol: string, route: string, ...others: ReadonlyArray<string>) =>
  ProviderProtocol.make({
    protocol: WireProtocol.make(protocol),
    upstream: CredentialUpstream.make("https://plan.test"),
    routes: [RoutePattern.make(route), ...others.map((other) => RoutePattern.make(other))],
    key: KeyHeader.make({ header: HeaderName.make("x-api-key"), scheme: "none" }),
  });

/** A provider that only these tests define, which serves `protocols` with one key. */
const plan = (...protocols: ReadonlyArray<ProviderProtocol>) =>
  ModelProvider.makeOption({
    id: ModelProviderId.make("test-plan"),
    slot: GatewaySlot.make("test-plan"),
    label: "Test plan",
    protocols: [protocols[0] ?? serving("plan-messages", "/v1/messages"), ...protocols.slice(1)],
    credentials: [ApiKeyCredential.make({ variable: GatewayVariable.make("TEST_PLAN_API_KEY") })],
  });

describe("model providers", () => {
  it("removes the parameters that can carry a key from an upstream query, and keeps the rest as written", () => {
    assert.deepStrictEqual(
      [
        "?alt=sse&key=ugw1.token",
        "?key=ugw1.token",
        "?k%65y=ugw1.token&alt=sse",
        "?key&alt=sse",
        "?KEY=ugw1.token&alt=sse",
        "?alt=sse&access_token=ugw1.token",
        "?Access%5FToken=ugw1.token&alt=sse",
        "?$key=ugw1.token&alt=sse",
        "?alt=sse&%24KEY=ugw1.token",
        "?alt=sse&keys=kept&q=a%20b+c",
        "?bad=%zz",
        "",
      ].map(upstreamSearch),
      [
        "?alt=sse",
        "",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse",
        "?alt=sse&keys=kept&q=a%20b+c",
        "?bad=%zz",
        "",
      ],
    );
  });

  it("matches a placeholder to one plain segment, and no dot, empty, or encoded segment", () => {
    const model = serving("plan-models", "/v1/models/{model}");
    const stream = serving("plan-stream", "/v1beta/models/{model}:streamGenerateContent");
    assert.isTrue(model.serves("/v1/models/claude-haiku-5.5"));
    assert.isTrue(stream.serves("/v1beta/models/gemini-3:streamGenerateContent"));
    for (const path of [
      "/v1/models/..",
      "/v1/models/.hidden",
      "/v1/models/",
      "/v1/models/a%2Fb",
      "/v1/models/a/b",
      "/v1/modelsX/a",
      "v1/models/a",
    ])
      assert.isFalse(model.serves(path), path);
    assert.isFalse(stream.serves("/v1beta/models/gemini-3:generateContent"));
    RoutePattern.makeOption("/v1//messages").pipe(Option.isNone, assert);
    RoutePattern.makeOption("/v1/messages/").pipe(Option.isNone, assert);
  });

  it("refuses a route with a . or .. segment", () => {
    for (const route of ["/v1/./messages", "/v1/../messages", "/v1/..", "/."])
      assert(Option.isNone(RoutePattern.makeOption(route)), route);
    RoutePattern.makeOption("/v1/.well-known/a..b").pipe(Option.isSome, assert);
  });

  it("refuses two placeholders in one segment without a literal between them", () => {
    RoutePattern.makeOption("/v1/{a}{b}x").pipe(Option.isNone, assert);
    RoutePattern.makeOption("/v1/{a}{b}{c}x").pipe(Option.isNone, assert);
    RoutePattern.makeOption("/v1/{a}-{b}").pipe(Option.isSome, assert);
    RoutePattern.makeOption("/v1/{a}/{b}").pipe(Option.isSome, assert);
  });

  it("matches a long path in time linear in its length, even with placeholders a literal can end", () => {
    const pairs = serving("plan-pairs", "/v1/{a}-{b}-{c}x", "/v1/{a}.{b}");
    const long = `/v1/${"a-".repeat(8_000)}`;
    const started = performance.now();
    assert.isFalse(pairs.serves(long));
    assert.isTrue(pairs.serves(`${long}ax`));
    assert.isTrue(pairs.serves("/v1/a.b.c"));
    assert.isFalse(pairs.serves("/v1/a."));
    assert.isBelow(performance.now() - started, 2_000);
  });

  it("refuses a key in a hop-by-hop header or a header that frames the body", () => {
    for (const header of [
      "host",
      "content-type",
      "content-length",
      "content-encoding",
      "connection",
      "transfer-encoding",
      "te",
      "upgrade",
    ])
      assert(
        Option.isNone(KeyHeader.makeOption({ header: HeaderName.make(header), scheme: "none" })),
        header,
      );
    KeyHeader.makeOption({ header: HeaderName.make("x-goog-api-key"), scheme: "none" }).pipe(
      Option.isSome,
      assert,
    );
  });

  it.each([
    "http://plan.example.net/openai/v1",
    "http://0.0.0.0:8080",
    "http://[::ffff:127.0.0.1]",
    "http://localhost.",
    "http://evillocalhost",
    "http://notlocalhost:8080",
  ])(
    "refuses %s as the upstream of a protocol, so a key never goes there in cleartext",
    (upstream) => {
      const decoded = Schema.decodeOption(ProviderProtocol)({
        protocol: "plan-chat",
        upstream,
        routes: ["/chat/completions"],
        key: { header: "authorization", scheme: "bearer" },
        methods: Option.none(),
      });
      assert.isTrue(Option.isNone(decoded));
      assert.isTrue(Option.isNone(CredentialUpstream.makeOption(upstream)));
    },
  );

  it.each([
    "https://plan.example.net/openai/v1",
    "http://localhost:8080",
    "http://127.0.0.1:9000/v1",
    "http://[::1]:9000",
  ])("accepts %s as the upstream of a protocol", (upstream) => {
    const decoded = Schema.decodeOption(ProviderProtocol)({
      protocol: "plan-chat",
      upstream,
      routes: ["/chat/completions"],
      key: { header: "authorization", scheme: "bearer" },
      methods: Option.none(),
    });
    assert.deepStrictEqual(
      Option.map(decoded, (protocol) => protocol.upstream),
      Option.some(CredentialUpstream.make(upstream)),
    );
  });

  it("finds a provider by slot or by ID, and decodes either name to the slot", () => {
    assert.deepStrictEqual(modelProviders.find("anthropic-messages"), Option.some(anthropic));
    assert.deepStrictEqual(modelProviders.find("openai"), Option.some(openai));
    assert.deepStrictEqual(modelProviders.find("google"), Option.some(google));
    modelProviders.find("mistral").pipe(Option.isNone, assert);
    const decode = Schema.decodeUnknownOption(modelProviders.slotFromName);
    assert.deepStrictEqual(decode("openai"), Option.some("openai-responses"));
    assert.deepStrictEqual(decode("anthropic-messages"), Option.some("anthropic-messages"));
    assert.deepStrictEqual(decode("google"), Option.some("google"));
    decode("mistral").pipe(Option.isNone, assert);
    assert.deepStrictEqual(
      Schema.encodeOption(modelProviders.slotFromName)(GatewaySlot.make("openai-responses")),
      Option.some("openai-responses"),
    );
  });

  it("splits a path into the provider that its first segment names and the rest", () => {
    assert.deepStrictEqual(
      modelProviders.target("/anthropic-messages/v1/messages"),
      Option.some({ provider: anthropic, rest: "/v1/messages", legacy: false }),
    );
    assert.deepStrictEqual(
      modelProviders.target("/openai/v1/responses"),
      Option.some({ provider: openai, rest: "/v1/responses", legacy: true }),
    );
    assert.deepStrictEqual(
      modelProviders.target("/openai-responses"),
      Option.some({ provider: openai, rest: "", legacy: false }),
    );
    assert.deepStrictEqual(
      modelProviders.target("/google/v1beta/models/gemini-4-neon:streamGenerateContent"),
      Option.some({
        provider: google,
        rest: "/v1beta/models/gemini-4-neon:streamGenerateContent",
        legacy: false,
      }),
    );
    for (const path of ["/mistral/v1/models", "/", "anthropic/v1/messages", "/Anthropic/v1"])
      assert(Option.isNone(modelProviders.target(path)), path);
  });

  it("splits a path under a slot that is also its provider's ID without the legacy flag", () => {
    const plan = ModelProvider.make({
      ...openai,
      id: ModelProviderId.make("test-plan"),
      slot: GatewaySlot.make("test-plan"),
    });
    const catalog = ModelProviderCatalog.make({ providers: [anthropic, plan] });
    assert.deepStrictEqual(
      catalog.target("/test-plan/v1/responses"),
      Option.some({ provider: plan, rest: "/v1/responses", legacy: false }),
    );
    assert.deepStrictEqual(
      catalog.target("/anthropic/v1/messages"),
      Option.some({ provider: anthropic, rest: "/v1/messages", legacy: true }),
    );
  });

  it("refuses a provider name that names two providers", () => {
    const renamed = (id: string, slot: string) =>
      ModelProvider.make({
        ...openai,
        id: ModelProviderId.make(id),
        slot: GatewaySlot.make(slot),
      });
    ModelProviderCatalog.makeOption({
      providers: [anthropic, renamed("anthropic-messages", "other")],
    }).pipe(Option.isNone, assert);
    ModelProviderCatalog.makeOption({ providers: [anthropic, renamed("other", "other")] }).pipe(
      Option.isSome,
      assert,
    );
    const keyOnly = (id: string, slot: string) =>
      ModelProvider.make({
        id: ModelProviderId.make(id),
        slot: GatewaySlot.make(slot),
        label: "Test plan",
        protocols: [serving("plan-messages", "/v1/messages")],
        credentials: [
          ApiKeyCredential.make({ variable: GatewayVariable.make("TEST_PLAN_API_KEY") }),
        ],
      });
    ModelProviderCatalog.makeOption({
      providers: [anthropic, keyOnly("claude", "claude-key")],
    }).pipe(Option.isNone, assert);
    ModelProviderCatalog.makeOption({ providers: [openai, keyOnly("other", "chatgpt")] }).pipe(
      Option.isNone,
      assert,
    );
  });

  it("selects a provider by its slot, its ID, or its subscription login, and none by a name that selects two", () => {
    const providers = modelProviders.providers;
    const selected = (name: string) =>
      Option.map(
        selectProvider(providers, name, (provider) => provider),
        ({ slot }) => slot,
      );
    assert.deepStrictEqual(
      ["anthropic-messages", "anthropic", "claude", "chatgpt", "google", "mistral"].map(selected),
      [
        Option.some(anthropic.slot),
        Option.some(anthropic.slot),
        Option.some(anthropic.slot),
        Option.some(openai.slot),
        Option.some(google.slot),
        Option.none(),
      ],
    );
    const listed = [
      { slot: "anthropic-messages", id: "anthropic", login: Option.some("claude" as const) },
      { slot: "claude-key", id: "claude", login: Option.none() },
    ];
    selectProvider(listed, "claude", (provider) => provider).pipe(Option.isNone, assert);
    assert.deepStrictEqual(
      selectProvider(listed, "claude-key", (provider) => provider),
      Option.some(listed[1]),
    );
  });

  it("refuses two protocols of one provider whose routes can match one path", () => {
    for (const [left, right] of [
      ["/v1/messages", "/v1/messages"],
      ["/v1/models/{model}", "/v1/models/gpt-5"],
      ["/v1/{kind}/list", "/v1/models/{model}"],
      ["/v1/{name}.json", "/v1/x{suffix}"],
      ["/v1/{model}:count", "/v1/{a}-{b}:count"],
    ] as const)
      assert(
        Option.isNone(plan(serving("plan-left", left), serving("plan-right", right))),
        `${left} ${right}`,
      );
    for (const [left, right] of [
      ["/v1/models/{model}", "/v1/models/{model}:streamGenerateContent"],
      ["/v1/{name}", "/v1/.well-known"],
      ["/v1/{name}", "/v1/a/b"],
      ["/v1/{model}:count", "/v1/{model}:generate"],
    ] as const)
      assert(
        Option.isSome(plan(serving("plan-left", left), serving("plan-right", right))),
        `${left} ${right}`,
      );
    plan(
      serving("plan-left", "/v1/models/{model}", "/v1/models/gpt-5"),
      serving("plan-right", "/v2"),
    ).pipe(Option.isSome, assert);
  });

  it("accepts the methods listed for each route, and refuses methods for another path", () => {
    const [messages] = anthropic.protocols;
    assert.deepStrictEqual(
      [
        messages.allows("POST", "/v1/messages"),
        messages.allows("GET", "/v1/messages"),
        messages.allows("GET", "/v1/models/claude-opus-4-5"),
        messages.allows("DELETE", "/v1/models/claude-opus-4-5"),
        messages.allows("POST", "/v1/files"),
      ],
      [true, false, true, false, false],
    );
    ProviderProtocol.makeOption({
      ...messages,
      methods: Option.some({ [RoutePattern.make("/v1/files")]: ["POST"] }),
    }).pipe(Option.isNone, assert);
  });

  it("keeps the gateway caller token in a valid header separate from every provider key", () => {
    assert.notInclude(modelProviders.keyHeaders, HeaderName.make(GATEWAY_TOKEN_HEADER));
  });

  it("routes Pi's Responses path only through the ChatGPT subscription", () => {
    assert.deepStrictEqual(openai.login, Option.some("chatgpt"));
    const path = "/v1/codex/responses";
    assert.isTrue(Option.isNone(openai.protocolFor(path)));
    assert.deepStrictEqual(openai.aliasesFor("api-key"), []);
    assert.strictEqual(
      openai.aliasesFor("subscription").find((alias) => alias.path === path)?.target,
      "/v1/responses",
    );
  });

  it("decodes a subscription written before aliases without adding routes", () => {
    const credential = Schema.decodeOption(SubscriptionCredential)({
      _tag: "Subscription",
      login: "claude",
      variable: "TEST_TOKEN",
    });
    assert.deepStrictEqual(Option.getOrThrow(credential).aliases, []);
  });

  it("requires literal, distinct alias paths outside all protocols and a target served by one", () => {
    const withAliases = (...aliases: ReadonlyArray<{ path: string; target: string }>) =>
      Schema.decodeResult(ModelProvider)({
        ...openai,
        protocols: [...openai.protocols, serving("plan-messages", "/v1/messages")],
        credentials: [
          { _tag: "Subscription", login: "chatgpt", variable: "TEST_AUTH_FILE", aliases },
        ],
      });
    const send = { path: "/send", target: "/v1/responses" };
    const chat = { path: "/chat", target: "/v1/messages" };
    assert.isTrue(Result.isSuccess(withAliases(send, chat)));
    for (const invalid of [
      { ...chat, path: send.path },
      { ...chat, path: "/v1/models" },
      { ...chat, target: "/v1/files" },
    ]) {
      const result = withAliases(send, invalid);
      assert(Result.isFailure(result));
      assert.include(result.failure.message, "distinct new path");
    }
    for (const invalid of [
      { ...chat, path: "/chat/{id}" },
      { ...chat, target: "/v1/{id}" },
    ]) {
      const result = withAliases(invalid);
      assert(Result.isFailure(result));
      assert.include(result.failure.message, "without placeholders");
    }
  });

  it("refuses two credentials of one kind", () => {
    ModelProvider.makeOption({
      ...anthropic,
      credentials: [
        ApiKeyCredential.make({ variable: GatewayVariable.make("FIRST_KEY") }),
        ApiKeyCredential.make({ variable: GatewayVariable.make("SECOND_KEY") }),
      ],
    }).pipe(Option.isNone, assert);
    assert.deepStrictEqual(anthropic.kinds, ["api-key", "subscription"]);
    assert.deepStrictEqual(anthropic.hosts, ["api.anthropic.com"]);
  });

  it("refuses a provider that reads one gateway variable for two purposes", () => {
    const own = Option.getOrThrow(plan());
    const key = GatewayVariable.make("TEST_PLAN_API_KEY");
    ModelProvider.makeOption({ ...own, upstreamVariable: Option.some(key) }).pipe(
      Option.isNone,
      assert,
    );
    ModelProvider.makeOption({
      ...own,
      credentials: [
        ApiKeyCredential.make({ variable: key }),
        SubscriptionCredential.make({ login: "claude", variable: key }),
      ],
    }).pipe(Option.isNone, assert);
    ModelProvider.makeOption({
      ...own,
      upstreamVariable: Option.some(GatewayVariable.make("TEST_PLAN_UPSTREAM")),
    }).pipe(Option.isSome, assert);
    for (const provider of modelProviders.providers)
      assert(Option.isSome(ModelProvider.makeOption(provider)), provider.id);
  });

  it("refuses two providers that read one credential or upstream variable", () => {
    const own = Option.getOrThrow(plan());
    const reading = (changes: Partial<ModelProvider>) =>
      ModelProviderCatalog.makeOption({
        providers: [anthropic, ModelProvider.make({ ...own, ...changes })],
      });
    reading({
      credentials: [ApiKeyCredential.make({ variable: GatewayVariable.make("ANTHROPIC_API_KEY") })],
    }).pipe(Option.isNone, assert);
    reading({
      upstreamVariable: Option.some(GatewayVariable.make("USINE_GATEWAY_ANTHROPIC_UPSTREAM")),
    }).pipe(Option.isNone, assert);
    reading({}).pipe(Option.isSome, assert);
    reading({ upstreamVariable: Option.some(GatewayVariable.make("TEST_PLAN_UPSTREAM")) }).pipe(
      Option.isSome,
      assert,
    );
  });

  it("declares OpenCode Go with a key that each path takes to its protocol's upstream and header", () => {
    ModelProvider.makeOption({ ...opencodeGo }).pipe(Option.isSome, assert);
    ModelProviderCatalog.makeOption({ providers: modelProviders.providers }).pipe(
      Option.isSome,
      assert,
    );
    assert.deepStrictEqual(opencodeGo.kinds, ["api-key"]);
    assert.deepStrictEqual(opencodeGo.aliasesFor("subscription"), []);
    assert(Option.isNone(opencodeGo.login));
    assert(Option.isNone(opencodeGo.sharedUpstream));
    assert.deepStrictEqual(opencodeGo.hosts, ["opencode.ai"]);
    const served = (path: string) =>
      Option.map(opencodeGo.protocolFor(path), ({ upstream, key }) => [
        `${upstream}${path}`,
        key.header,
        key.value("go-key"),
      ]);
    assert.deepStrictEqual(
      [
        "/chat/completions",
        "/responses",
        "/messages",
        "/models/gemini-4-argon:streamGenerateContent",
      ].map(served),
      [
        Option.some([
          "https://opencode.ai/inference/go/openai/v1/chat/completions",
          "authorization",
          "Bearer go-key",
        ]),
        Option.some([
          "https://opencode.ai/inference/go/openai/v1/responses",
          "authorization",
          "Bearer go-key",
        ]),
        Option.some([
          "https://opencode.ai/inference/go/anthropic/v1/messages",
          "x-api-key",
          "go-key",
        ]),
        Option.some([
          "https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent",
          "x-goog-api-key",
          "go-key",
        ]),
      ],
    );
    for (const path of [
      "/v1/chat/completions",
      "/models",
      "/models/gemini-4-argon:generateContent",
      "/messages/count_tokens",
    ])
      assert(Option.isNone(opencodeGo.protocolFor(path)), path);
    assert.isFalse(opencodeGo.protocols[0].allows("GET", "/chat/completions"));
    for (const header of [
      "x-opencode-session-id",
      "x-session-id",
      "anthropic-beta",
      "content-type",
    ])
      assert.isTrue(opencodeGo.passes(header), header);
    for (const header of ["x-forwarded-for", "cookie", "openai-organization"])
      assert.isFalse(opencodeGo.passes(header), header);
  });

  it("declares Google with Gemini Developer API routes and x-goog-api-key", () => {
    assert.strictEqual(google.id, "google");
    assert.strictEqual(google.slot, "google");
    assert.deepStrictEqual(google.hosts, ["generativelanguage.googleapis.com"]);
    assert.deepStrictEqual(google.kinds, ["api-key"]);
    assert.strictEqual(google.protocols.length, 1);
    const [protocol] = google.protocols;
    assert.strictEqual(protocol.key.header, "x-goog-api-key");
    assert.strictEqual(protocol.key.value("gem-key"), "gem-key");
    assert.isTrue(protocol.allows("POST", "/v1beta/models/gemini-4-neon:streamGenerateContent"));
    assert.isTrue(protocol.allows("POST", "/v1beta/models/gemini-4-neon:generateContent"));
    assert.isTrue(protocol.allows("POST", "/v1beta/models/gemini-4-neon:countTokens"));
    assert.isTrue(protocol.allows("GET", "/v1beta/models"));
    assert.isTrue(protocol.allows("GET", "/v1beta/models/gemini-4-neon"));
    assert.isFalse(protocol.allows("GET", "/v1beta/models/gemini-4-neon:streamGenerateContent"));
    assert.isFalse(protocol.allows("POST", "/v1beta/models"));
    assert.isFalse(protocol.serves("/v1/models"));
  });

  it("passes every header but cookie for a provider without a pass-through list", () => {
    for (const provider of [anthropic, openai, google]) {
      assert.isTrue(provider.passes("anthropic-version"), provider.id);
      assert.isTrue(provider.passes("openai-organization"), provider.id);
      assert.isFalse(provider.passes("cookie"), provider.id);
    }
  });
});
