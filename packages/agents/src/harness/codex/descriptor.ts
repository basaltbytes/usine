import { Harness } from "@usine/core/agent/brain";
import { BillingPool, PoolDescriptor } from "@usine/core/agent/pool";
import { openai } from "@usine/core/agent/provider";
import { Option } from "effect";
import { CODEX_PROTOCOL } from "../../protocol/codex/version.ts";
import { CapabilityProfile, Lacking } from "../capability.ts";
import {
  CredentialWiring,
  HarnessCredential,
  HarnessDescriptor,
  ResumeCommand,
  WorkerRequirements,
} from "../harness.ts";
import { apiKeys, HarnessPool } from "../pool.ts";

/** The ChatGPT subscription. Codex reports its primary and secondary windows together. */
export const chatgptPlan = PoolDescriptor.make({
  id: BillingPool.make("chatgptPlan"),
  label: "ChatGPT plan",
  billing: "plan",
  windows: "together",
});

/**
 * The Codex CLI release that worker images install: the app-server protocol release in
 * `CODEX_PROTOCOL`, whose schema and types the decoders and the conformance check come from.
 */
export const CODEX_CLI_VERSION = CODEX_PROTOCOL.version;

/**
 * The Codex CLI release that recorded the Codex replay fixtures. Preflight accepts it in usine's
 * images until those fixtures are recorded again on {@link CODEX_CLI_VERSION}. Where the user
 * installs the CLI, it is the oldest release that preflight accepts.
 */
const CODEX_FIXTURE_VERSION = "0.164.0";

/**
 * Model requests with more input tokens than this, cache reads and writes included, are priced at
 * OpenAI's long-context rates for the whole request.
 */
export const LONG_CONTEXT_INPUT_TOKENS = 272_000;

interface Rates {
  readonly input: number;
  readonly cachedInput: number;
  readonly cacheWrite?: number;
  readonly output: number;
}

// Above LONG_CONTEXT_INPUT_TOKENS, input and cache rates double and output costs 1.5 times as
// much, on each model page that has a 1.05M context window.
const withLongContext = (rates: Rates) => ({
  ...rates,
  longContext: {
    input: rates.input * 2,
    cachedInput: rates.cachedInput * 2,
    cacheWrite: (rates.cacheWrite ?? rates.input) * 2,
    output: rates.output * 1.5,
  },
});

// Standard tier. Read from https://developers.openai.com/api/docs/pricing on 2026-10-26, from
// https://developers.openai.com/api/docs/models/<model> for the GPT-6.2 models and gpt-6.1-terra
// on 2026-11-24 and for gpt-6.3-astra on 2026-12-11, and the long-context rule from each model
// page on 2026-11-30. Cache writes use
// the 30-minute rate, as Codex sets no retention.
const prices = {
  "gpt-6.3-astra": withLongContext({ input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }),
  "gpt-6.2-astra": withLongContext({ input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 }),
  "gpt-6.2-sol": withLongContext({ input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }),
  "gpt-6.1-terra": withLongContext({ input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 }),
  "gpt-6-astra": withLongContext({ input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 }),
  "gpt-6.1-sol": withLongContext({ input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 }),
  "gpt-6-sol": withLongContext({ input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 }),
  "gpt-6-luna": withLongContext({ input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 }),
  "gpt-5.6-sol": withLongContext({ input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 }),
  "gpt-5.6-terra": withLongContext({ input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 }),
  "gpt-5.6-luna": withLongContext({ input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 }),
  "gpt-5.5": withLongContext({ input: 5, cachedInput: 0.5, output: 30 }),
  "gpt-5.4": withLongContext({ input: 2.5, cachedInput: 0.25, output: 15 }),
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-5.2": { input: 1.75, cachedInput: 0.175, output: 14 },
};

/**
 * The ID of the model provider that the Cloudflare sandbox image's Codex configuration defines and
 * selects (`packages/cloudflare/image/codex-config.toml`).
 */
export const CODEX_SANDBOX_PROVIDER = "usine";

/**
 * The variable that holds the base URL of the sandbox's model provider. When a Codex process's
 * environment sets it, the app-server launch overrides the `base_url` of
 * {@link CODEX_SANDBOX_PROVIDER}, because Codex reads a provider's base URL only from its
 * configuration.
 */
export const CODEX_SANDBOX_BASE_URL = "USINE_CODEX_BASE_URL";

/**
 * Returns a `config.toml` that selects model provider `id`. With `modelCatalog`, Codex lists the
 * models that the provider's `/models` route returns in the ChatGPT catalog shape instead of the
 * catalog bundled in its binary; any other answer gives an empty model list.
 */
const credentialConfig = (id: string, name: string, tokenVariable: string, modelCatalog = false) =>
  [
    `model_provider = "${id}"`,
    "",
    `[model_providers.${id}]`,
    `name = "${name}"`,
    'base_url = "{{baseUrl}}"',
    `env_key = "${tokenVariable}"`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    ...(modelCatalog ? ['model_catalog_url = "{{baseUrl}}/models"'] : []),
    "",
  ].join("\n");

const gatewayWiring = (modelCatalog: boolean) =>
  CredentialWiring.make({
    tokenVariable: "USINE_GATEWAY_TOKEN",
    environment: { CODEX_HOME: "{{home}}" },
    files: {
      "config.toml": credentialConfig(
        "usine-gateway",
        "usine gateway",
        "USINE_GATEWAY_TOKEN",
        modelCatalog,
      ),
    },
  });

const closedToolsLacking = Lacking.make({
  capability: "closed-tools",
  reason:
    "Codex lists apply_patch, its code-mode exec and wait tools, and its MCP resource tools in every thread: its model catalog turns them on, and no thread setting short of replacing the catalog turns them off",
});

export const codexToolNameRule = {
  maxLength: 128,
  reserved: new Set(["mcp"]),
  reservedPrefix: "mcp__",
};

/** What Codex can do with a subscription, or its own login. */
const planCapabilities = {
  supported: [
    "resume-session",
    "steer",
    "interrupt",
    "token-usage",
    "model-check",
    "plan-windows",
    "structured-output",
    "ephemeral",
    "usine-tools",
  ],
  lacking: [
    closedToolsLacking,
    Lacking.make({
      capability: "cost-usd",
      reason: "Codex reports tokens; usine estimates USD from a price table",
    }),
  ],
} satisfies Pick<CapabilityProfile, "supported" | "lacking">;

export const codex = HarnessDescriptor.make({
  id: Harness.make("codex"),
  label: "Codex",
  mark: Option.getOrNull(openai.mark),
  worker: WorkerRequirements.make({
    install: [{ name: "@openai/codex", version: CODEX_CLI_VERSION }],
    versions: [CODEX_CLI_VERSION, CODEX_FIXTURE_VERSION],
    minimumVersion: Option.some(CODEX_FIXTURE_VERSION),
    login: {
      environment: ["CODEX_HOME"],
      mounted: [".codex/auth.json"],
      seeded: [".codex/config.toml"],
      managed: true,
    },
    credential: Option.some(
      HarnessCredential.make({
        slotPath: "/v1",
        home: Option.some("CODEX_HOME"),
        gateway: gatewayWiring(false),
        // With a ChatGPT login, the gateway's `/models` route returns the login's catalog, which
        // lists models newer than the bundled one. An API key's upstream answers in another shape.
        gatewaySubscription: Option.some(gatewayWiring(true)),
        apiKey: CredentialWiring.make({
          tokenVariable: "OPENAI_API_KEY",
          environment: { CODEX_HOME: "{{home}}" },
          files: {
            "config.toml": credentialConfig("usine-openai", "OpenAI API key", "OPENAI_API_KEY"),
          },
        }),
        cloudflare: CredentialWiring.make({
          tokenVariable: "OPENAI_API_KEY",
          environment: { [CODEX_SANDBOX_BASE_URL]: "{{baseUrl}}" },
          files: {},
        }),
        hosts: ["chatgpt.com", "auth.openai.com"],
      }),
    ),
  }),
  providers: [openai],
  capabilities: [
    CapabilityProfile.make({
      placements: ["orchestrator", "local", "ssh", "container", "sandbox"],
      credentials: ["host-login", "gateway-subscription"],
      ...planCapabilities,
    }),
    CapabilityProfile.make({
      placements: ["computer"],
      credentials: ["host-login"],
      ...planCapabilities,
    }),
    CapabilityProfile.make({
      placements: ["orchestrator", "local", "ssh", "container", "sandbox"],
      credentials: ["gateway", "gateway-api-key", "api-key"],
      supported: [
        "resume-session",
        "steer",
        "interrupt",
        "token-usage",
        "model-check",
        "structured-output",
        "ephemeral",
        "usine-tools",
      ],
      lacking: [
        closedToolsLacking,
        Lacking.make({
          capability: "cost-usd",
          reason: "Codex reports tokens; usine estimates USD from a price table",
        }),
        Lacking.make({
          capability: "plan-windows",
          reason:
            "API keys and unreported gateway credentials have no verified subscription rate windows",
        }),
      ],
    }),
  ],
  placementReason: "The harness requires a process host",
  credentialReason:
    "The harness requires its own login or a provider credential on the gateway or attempt",
  pools: [
    HarnessPool.make({ pool: apiKeys, routes: ["gateway-api-key"] }),
    HarnessPool.make({ pool: chatgptPlan, routes: ["gateway-subscription"] }),
  ],
  prices: Option.some(prices),
  handoff: ResumeCommand.make({
    command: "codex resume --",
    homeVariable: "CODEX_HOME",
    gateway: false,
  }),
});
