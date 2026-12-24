import type { harnessesLive } from "@usine/agents/harness/node";
import { NodeCrypto } from "@effect/platform-node";
import {
  anthropic,
  CredentialUpstream,
  GatewaySlot,
  type ModelProviderCatalog,
  modelProviders,
  opencodeGo,
} from "@usine/core/agent/provider";
import {
  GatewayAdminPort,
  GatewayDomain,
  SshDestination,
  type WorkerName,
} from "@usine/core/worker";
import {
  AdminToken,
  adminRoutes,
  ApiKey,
  LlmProvider,
  Attachments,
  CallerKey,
  CallerTokens,
  GatewaySettings,
  SettingsInForce,
  gatewayServices,
  GITHUB_ORIGINS,
  type LlmProviders,
  parseEgressAllowlist,
} from "@usine/gateway";
import { LlmProviderList } from "@usine/gateway/admin";
import {
  Effect,
  FileSystem,
  Latch,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
  Clock,
  Duration,
} from "effect";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  HttpClientError,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type { StubParent, StubStorage } from "@usine/durable/testing";
import type { SshExecutorOptions, SshWorkerAddress } from "../../../src/ssh/ssh.ts";
import { ADDRESS, executorLayer, type fakeMachine, type mintingProvider } from "../support.ts";

const DOMAIN = GatewayDomain.make("gw.test");
const ADMIN_TOKEN = "admin-token-for-executor-tests-0123456789";
/** The Gateway's SSH destination, a Host alias. */
const GATEWAY = SshDestination.make("usine-gateway");

/**
 * Returns the test Worker's address behind the Gateway at `gw.test`, with `adminToken`. By
 * default the Gateway has the Anthropic credential because the test brain is Claude Code.
 * `name` and `gateway` select another Worker or another SSH destination for the same Gateway.
 */
export const gatewayAddress = (
  options: {
    readonly llmProviders?: ReadonlyArray<string>;
    readonly adminToken?: string;
    readonly name?: WorkerName;
    readonly gateway?: SshDestination;
  } = {},
): SshWorkerAddress => ({
  ...ADDRESS,
  name: options.name ?? ADDRESS.name,
  gateway: Option.some({
    domain: DOMAIN,
    destination: options.gateway ?? GATEWAY,
    adminPort: GatewayAdminPort.make(7070),
    adminToken: Redacted.make(options.adminToken ?? ADMIN_TOKEN),
    llmProviders: (options.llmProviders ?? ["anthropic-messages"]).map((slot) =>
      GatewaySlot.make(slot),
    ),
  }),
});

/** An attach or renew request body as sent by the executor, before decoding. */
const SentAttachRequest = Schema.Struct({
  worker: Schema.String,
  repository: Schema.String,
  credential: Schema.Union([
    Schema.TaggedStruct("InstallationCredential", { token: Schema.String }),
    Schema.TaggedStruct("AnonymousCredential", {}),
  ]),
  expiresAt: Schema.String,
});

/** Returns the installation token in an attach or renew request, or `None` if it has none. */
export const sentToken = ({ body }: Pick<AdminCall, "body">): Option.Option<string> =>
  Option.flatMap(body, ({ credential }) =>
    credential._tag === "InstallationCredential" ? Option.some(credential.token) : Option.none(),
  );

interface AdminCall {
  readonly method: string;
  readonly path: string;
  readonly body: Option.Option<typeof SentAttachRequest.Type>;
  /** The number of commands the machine had run when the request was sent. */
  readonly machineCalls: number;
  readonly port: number;
  /** Whether a live forward on that port delivered the request to the admin API. */
  readonly delivered: boolean;
}

const decoder = new TextDecoder();
const decodeAttachRequest = Schema.decodeUnknownOption(Schema.fromJsonString(SentAttachRequest));

const bodyOf = (body: { readonly _tag: string }): AdminCall["body"] =>
  "body" in body && body.body instanceof Uint8Array
    ? decodeAttachRequest(decoder.decode(body.body))
    : Option.none();

/** The default Gateway LLM providers: an Anthropic API key, matching `gatewayAddress`. */
const GATEWAY_PROVIDERS: LlmProviders = {
  [anthropic.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
    credential: ApiKey.make({ key: Redacted.make("sk-ant-api03-for-executor-tests") }),
  }),
};

/** Returns the LLM providers of a Gateway that holds only the OpenCode Go slot, with `key`. */
export const openCodeGoProviders = (key: string): LlmProviders => ({
  [opencodeGo.slot]: LlmProvider.make({
    upstream: Option.none(),
    credential: ApiKey.make({ key: Redacted.make(key) }),
  }),
});

/**
 * Returns a Gateway's real admin API and attachment store, served in memory. Handlers run in
 * the caller's fiber, so the test clock applies to expiries. A request is handled
 * only through a live forward of `machine` on its port; otherwise it fails as a refused
 * connection.
 *
 * - `calls` records each request the executor sent, before the admin API handles it.
 * - `beforeAttachResponse` runs once an attachment is stored, before the executor gets its response.
 * - A detach of an attachment in `refusedDetaches` returns a server error.
 * - While `reportsProviders` is false, the provider list returns 404.
 * - While `reportsSlots` is false, the provider list omits the slots the Gateway serves, as a
 *   Gateway from before the provider catalog did.
 * - While `reportsSlotCredentials` is false, the provider list omits each slot's credential and
 *   lists every slot that holds one in `providers`, as a Gateway from before slot credentials did.
 * - While `beforeProtocolSlots` is true, the provider list names providers by ID and omits the
 *   slots, as a Gateway from before slots did, and the provider-credentials routes return 404.
 * - `laterKinds` maps a slot to a credential kind that this orchestrator doesn't know, which the
 *   provider list reports for the slot in `slots`, and in `providers` if it lists the slot, as a
 *   later Gateway could.
 * - The Gateway serves the slots of `catalog`.
 * - `settled` waits until no admin request is in flight.
 */
export const fakeGateway = (
  machine: ReturnType<typeof fakeMachine>,
  providers: LlmProviders = GATEWAY_PROVIDERS,
  catalog: ModelProviderCatalog = modelProviders,
) => {
  const calls: Array<AdminCall> = [];
  const switches = {
    beforeAttachResponse: Effect.void,
    refusedDetaches: new Set<string>(),
    reportsProviders: true,
    reportsSlots: true,
    reportsSlotCredentials: true,
    beforeProtocolSlots: false,
    laterKinds: new Map<string, string>(),
  };
  let inFlight = 0;
  const idle = Latch.makeUnsafe(true);
  const tracked = <A, E, R>(request: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        inFlight += 1;
        idle.closeUnsafe();
      }),
      () => request,
      () =>
        Effect.sync(() => {
          inFlight -= 1;
          if (inFlight === 0) idle.openUnsafe();
        }),
    );
  const settings = Layer.effect(
    GatewaySettings,
    Effect.gen(function* () {
      return {
        domain: DOMAIN,
        github: GITHUB_ORIGINS,
        catalog,
        providers,
        upstreams: {},
        egress: Result.getOrThrow(parseEgressAllowlist("")),
        adminToken: yield* Schema.decodeEffect(AdminToken)(ADMIN_TOKEN),
        callerKey: yield* Schema.decodeEffect(CallerKey)(
          "caller-key-for-executor-tests-0123456789",
        ),
      };
    }),
  );
  // The admin API reads no ChatGPT login, so the logins get no file system or token endpoint.
  const noChatGptLogin = Layer.mergeAll(
    FileSystem.layerNoop({}),
    Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make(() => Effect.die(new Error("the test Gateway refreshes no ChatGPT login"))),
    ),
  );
  const services = gatewayServices.pipe(
    Layer.provideMerge(settings),
    Layer.provide(noChatGptLogin),
    Layer.provide(NodeCrypto.layer),
  );
  const client = Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(adminRoutes);
      const services = yield* Effect.context<
        Attachments | CallerTokens | SettingsInForce | GatewaySettings
      >();
      return HttpClient.make((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          const path = url.pathname;
          const port = Number(url.port);
          const forward = machine.state.forwards.find(
            (candidate) => candidate.port === port && candidate.live,
          );
          const delivered = forward?.carries === true;
          calls.push({
            method: request.method,
            path,
            body: bodyOf(request.body),
            machineCalls: machine.state.calls.length,
            port,
            delivered,
          });
          if (!delivered)
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description:
                  forward?.carries === true
                    ? "socket hang up"
                    : `connect ECONNREFUSED 127.0.0.1:${String(port)}`,
              }),
            });
          const detached = path.slice("/v1/attachments/".length);
          if (request.method === "DELETE" && switches.refusedDetaches.has(detached))
            return HttpServerResponse.toClientResponse(
              HttpServerResponse.text("refused by the test", { status: 500 }),
              { request },
            );
          // A Gateway without the route returns an empty 404.
          if (
            (path === "/v1/providers" && !switches.reportsProviders) ||
            (path.startsWith("/v1/provider-credentials") && switches.beforeProtocolSlots)
          )
            return HttpServerResponse.toClientResponse(HttpServerResponse.empty({ status: 404 }), {
              request,
            });
          if (
            path === "/v1/providers" &&
            (switches.beforeProtocolSlots || !switches.reportsSlots)
          ) {
            const { providers } = yield* (yield* SettingsInForce).current;
            const reported = LlmProviderList.fromProviders(catalog, providers).providers.map(
              ({ provider, credential }) => ({
                provider: switches.beforeProtocolSlots
                  ? Option.match(catalog.find(provider), {
                      onNone: () => provider,
                      onSome: ({ id }) => id,
                    })
                  : provider,
                credential,
              }),
            );
            return HttpServerResponse.toClientResponse(
              HttpServerResponse.jsonUnsafe({ providers: reported }),
              { request },
            );
          }
          if (path === "/v1/providers" && switches.laterKinds.size > 0) {
            const { providers } = yield* (yield* SettingsInForce).current;
            const list = LlmProviderList.fromProviders(catalog, providers);
            const kindOf = (slot: string, credential: string | undefined) =>
              switches.laterKinds.get(slot) ?? credential;
            return HttpServerResponse.toClientResponse(
              HttpServerResponse.jsonUnsafe({
                providers: list.providers.map(({ provider, credential }) => ({
                  provider,
                  credential: kindOf(provider, credential),
                })),
                slots: (list.slots ?? []).map(({ slot, routes, credential }) => ({
                  slot,
                  routes,
                  credential: kindOf(slot, credential),
                })),
              }),
              { request },
            );
          }
          if (path === "/v1/providers" && !switches.reportsSlotCredentials) {
            const { providers } = yield* (yield* SettingsInForce).current;
            const slots = LlmProviderList.fromProviders(catalog, providers).slots ?? [];
            return HttpServerResponse.toClientResponse(
              HttpServerResponse.jsonUnsafe({
                providers: slots.flatMap(({ slot, credential }) =>
                  credential === undefined ? [] : [{ provider: slot, credential }],
                ),
                slots: slots.map(({ slot, routes }) => ({ slot, routes })),
              }),
              { request },
            );
          }
          const response = yield* handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromClientRequest(request),
            ),
            Effect.orDie,
          );
          if (request.method === "POST" && path === "/v1/attachments")
            yield* switches.beforeAttachResponse;
          return HttpServerResponse.toClientResponse(response, { request });
        }).pipe(Effect.scoped, Effect.provide(services), tracked),
      );
    }),
  ).pipe(Layer.provideMerge(services), Layer.provide(HttpServer.layerServices));
  return { calls, switches, layer: client, settled: idle.await };
};

/**
 * Returns the SSH executor for the test Worker behind the in-memory Gateway. The layer also
 * provides the Gateway so a test can read its attachment store.
 */
export const gatewayRuntime = (
  machine: ReturnType<typeof fakeMachine>,
  credentials: ReturnType<typeof mintingProvider>,
  gateway: ReturnType<typeof fakeGateway>,
  options: {
    readonly address?: SshWorkerAddress;
    readonly parent?: StubParent;
    readonly storage?: StubStorage;
    readonly harnesses?: typeof harnessesLive;
    /** Replaces the executor's own login and binary checks; the Gateway's checks still run. */
    readonly probes?: Pick<SshExecutorOptions, "harnessReadiness">;
  } = {},
) =>
  executorLayer(
    machine,
    credentials,
    options.address ?? gatewayAddress(),
    options.parent,
    options.storage,
    options.probes,
    options.harnesses,
  ).pipe(Layer.provideMerge(gateway.layer));

/**
 * Advances the test clock in ten-second steps, waiting after each until `gateway` has
 * responded to every admin request. Handlers use real cryptography, so a woken request must
 * finish before later steps trigger its 30-second timeout.
 */
export const advance = Effect.fn("GatewayTest.advance")(function* (
  gateway: ReturnType<typeof fakeGateway>,
  minutes: number,
) {
  for (let step = 0; step < minutes * 6; step += 1) {
    yield* TestClock.adjust("10 seconds");
    yield* gateway.settled;
  }
});

/**
 * Waits in real time until `holds` succeeds, advancing the test clock by `step` after each
 * wait if given. The executor picks forward ports with real I/O, which the test clock doesn't
 * drive.
 */
export const eventually = Effect.fn("GatewayTest.eventually")(function* (
  holds: () => boolean,
  step?: Duration.Input,
) {
  for (let turn = 0; turn < 400; turn += 1) {
    if (holds()) return;
    yield* Clock.Clock.defaultValue().sleep(Duration.millis(5));
    if (step !== undefined) yield* TestClock.adjust(step);
  }
  return yield* Effect.die(new Error("The awaited condition never held"));
});

/** Returns the in-memory Gateway's attachments. */
export const attachmentsInForce = Effect.gen(function* () {
  const store = yield* Attachments;
  return yield* store.list;
});

/** Returns the claims the Gateway decodes from a caller token it issued. */
export const claimsOf = Effect.fn("GatewayTest.claimsOf")(function* (token: string) {
  const tokens = yield* CallerTokens;
  return yield* tokens.verify(Redacted.make(token));
});
