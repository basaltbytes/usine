import { Harness } from "@usine/core/agent/brain";
import { BillingPool, PoolDescriptor } from "@usine/core/agent/pool";
import { google } from "@usine/core/agent/provider";
import { Option } from "effect";
import { CapabilityProfile, Lacking } from "../capability.ts";
import {
  CredentialWiring,
  HarnessCredential,
  HarnessDescriptor,
  ResumeCommand,
  WorkerRequirements,
} from "../harness.ts";
import { apiKeys, HarnessPool } from "../pool.ts";
import { antigravityMark } from "./mark.ts";

/** The Antigravity CLI (`agy`) release that worker images install. */
export const ANTIGRAVITY_CLI_VERSION = "1.6.5";

/**
 * The variable that names the attempt's Antigravity home directory, holding
 * `antigravity-cli/settings.json` and session state separate from the worker's home.
 */
export const ANTIGRAVITY_HOME = "USINE_ANTIGRAVITY_HOME";

/** The Google/Antigravity subscription pool used by `agy` host logins. */
export const antigravityPlan = PoolDescriptor.make({
  id: BillingPool.make("antigravityPlan"),
  label: "Antigravity plan",
  billing: "plan",
  windows: "none",
});

/**
 * Model requests with more input tokens than this, cache reads included, are priced at Google's
 * long-context tier for models that publish one.
 */
export const LONG_CONTEXT_INPUT_TOKENS = 200_000;

/** The `settings.json` content that switches `agy` to direct Gemini Developer API key mode. */
export const GEMINI_API_SETTINGS = '{"modelProvider":"gemini"}\n';

/**
 * Default environment variables injected on `host-login` launches so `agy` reads and refreshes
 * `~/.gemini/antigravity-cli/antigravity-oauth-token` instead of requiring a desktop keyring
 * (D-Bus Secret Service / `libsecret`) and skips background self-updates.
 */
export const ANTIGRAVITY_HOST_LOGIN_ENV = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
} as const;

// Standard Gemini Developer API USD per million tokens.
const prices = {
  "gemini-4-neon": { input: 3, cachedInput: 0.15, output: 15 },
  "gemini-4-carbon": { input: 4, cachedInput: 0.2, output: 20 },
  "gemini-4-hydrogen": { input: 1.5, cachedInput: 0.075, output: 7.5 },
  "gemini-4-argon": { input: 4, cachedInput: 0.2, output: 20 },
  "gemini-3.8-flash": { input: 0.75, cachedInput: 0.075, output: 3.75 },
  "gemini-3.7-flash": { input: 0.75, cachedInput: 0.075, output: 3.75 },
  "gemini-3.6-flash": { input: 0.75, cachedInput: 0.075, output: 3.75 },
  "gemini-3.5-flash": { input: 1.5, cachedInput: 0.15, output: 9 },
  "gemini-3.5-flash-lite": { input: 0.3, cachedInput: 0.03, output: 2.5 },
  "gemini-3.1-pro": {
    input: 2,
    cachedInput: 0.2,
    output: 12,
    longContext: { input: 4, cachedInput: 0.4, output: 18 },
  },
  "gemini-3.1-pro-preview": {
    input: 2,
    cachedInput: 0.2,
    output: 12,
    longContext: { input: 4, cachedInput: 0.4, output: 18 },
  },
  "gemini-3.1-flash-lite": { input: 0.25, cachedInput: 0.025, output: 1.5 },
  "gemini-3-flash-preview": { input: 0.5, cachedInput: 0.05, output: 3 },
  "gemini-2.5-pro": { input: 0.75, cachedInput: 0.075, output: 3.75 },
  "gemini-2.5-flash": { input: 0.3, cachedInput: 0.03, output: 2.5 },
  "gemini-2.5-flash-lite": { input: 0.1, cachedInput: 0.01, output: 0.4 },
};

const apiKeyWiring = CredentialWiring.make({
  tokenVariable: "GEMINI_API_KEY",
  environment: {
    GOOGLE_GEMINI_BASE_URL: "{{baseUrl}}",
    [ANTIGRAVITY_HOME]: "{{home}}",
  },
  files: {
    "antigravity-cli/settings.json": GEMINI_API_SETTINGS,
  },
});

export const antigravityToolNameRule = (group: string) => ({
  maxLength: 64 - `mcp_${group}_`.length,
  reserved: new Set<string>(),
});

const capabilities = {
  supported: [
    "resume-session",
    "steer",
    "interrupt",
    "usine-tools",
    "structured-output",
    "ephemeral",
    "token-usage",
    "model-check",
  ],
  lacking: [
    Lacking.make({
      capability: "closed-tools",
      reason:
        "Antigravity keeps its built-in workspace tools available in ACP sessions; no ACP session setting removes them",
    }),
    Lacking.make({
      capability: "cost-usd",
      reason: "Antigravity reports tokens; usine estimates USD from a price table",
    }),
    Lacking.make({
      capability: "plan-windows",
      reason: "Antigravity ACP sessions do not stream subscription rate-limit windows",
    }),
  ],
} satisfies Pick<CapabilityProfile, "supported" | "lacking">;

export const antigravity = HarnessDescriptor.make({
  id: Harness.make("antigravity"),
  label: "Antigravity",
  mark: antigravityMark,
  worker: WorkerRequirements.make({
    install: [{ name: "antigravity", version: ANTIGRAVITY_CLI_VERSION, method: "binary" }],
    versions: [ANTIGRAVITY_CLI_VERSION],
    minimumVersion: Option.some(ANTIGRAVITY_CLI_VERSION),
    login: {
      environment: [
        "GEMINI_API_KEY",
        "GOOGLE_GEMINI_BASE_URL",
        ANTIGRAVITY_HOME,
        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
        "AGY_ACP_FORCE_FILE_STORAGE",
        "AGY_CLI_DISABLE_AUTO_UPDATE",
      ],
      mounted: [".gemini/antigravity-cli/antigravity-oauth-token"],
      seeded: [".gemini/antigravity-cli/settings.json"],
    },
    credential: Option.some(
      HarnessCredential.make({
        // `agy` appends `/v1beta/models/{model}:streamGenerateContent?alt=sse` directly to
        // `GOOGLE_GEMINI_BASE_URL`.
        slotPath: "",
        home: Option.some(ANTIGRAVITY_HOME),
        gateway: apiKeyWiring,
        apiKey: apiKeyWiring,
        cloudflare: CredentialWiring.make({
          tokenVariable: "GEMINI_API_KEY",
          environment: { GOOGLE_GEMINI_BASE_URL: "{{baseUrl}}" },
          files: {},
        }),
        hosts: [
          "daily-cloudcode-pa.googleapis.com",
          "cloudcode-pa.googleapis.com",
          "oauth2.googleapis.com",
          "accounts.google.com",
        ],
      }),
    ),
  }),
  providers: [google],
  capabilities: [
    CapabilityProfile.make({
      placements: ["orchestrator", "local", "ssh", "container", "sandbox"],
      credentials: ["host-login", "gateway", "gateway-api-key", "api-key"],
      ...capabilities,
    }),
  ],
  placementReason: "Antigravity requires a process host",
  credentialReason:
    "Antigravity uses its own Google login or a Gemini API key from the attempt or the gateway",
  pools: [
    HarnessPool.make({ pool: apiKeys, routes: ["gateway-api-key", "api-key"] }),
    HarnessPool.make({ pool: antigravityPlan, routes: [] }),
  ],
  prices: Option.some(prices),
  handoff: ResumeCommand.make({
    command: "agy --resume",
    homeVariable: null,
    gateway: false,
  }),
});
