import { Harness } from "@usine/core/agent/brain";
import { anthropic, google, openai } from "@usine/core/agent/provider";
import { jsonKey } from "@usine/core/json-key";
import { GATEWAY_TOKEN_HEADER } from "@usine/core/worker";
import { Option } from "effect";
import { Base64Url } from "effect/encoding";
import { CapabilityProfile, Lacking } from "../capability.ts";
import {
  CredentialWiring,
  HarnessCredential,
  HarnessDescriptor,
  WorkerRequirements,
} from "../harness.ts";
import { apiKeys, HarnessPool } from "../pool.ts";
import { chatgptProvider, piLoginPools } from "./authentication.ts";
import { piMark } from "./mark.ts";

/**
 * Pi's default tools, named so that the global `defaultTools` setting can't add a tool whose
 * processes inherit this process's environment, such as `grep` or `find`.
 */
export const piChildToolNames = ["read", "bash", "edit", "write"];

export const piToolNameRule = {
  maxLength: 64,
  reserved: new Set([...piChildToolNames, "grep", "find", "ls"]),
};

const agentDir = "PI_CODING_AGENT_DIR";
const gatewayToken = "USINE_GATEWAY_TOKEN";

// Pi decodes the account claim before sending a request. The gateway replaces both headers.
const placeholder = [
  Base64Url.encode(jsonKey({ alg: "none", typ: "JWT" })),
  Base64Url.encode(jsonKey({ "https://api.openai.com/auth": { chatgpt_account_id: "usine" } })),
  "",
].join(".");

const subscription = CredentialWiring.make({
  tokenVariable: gatewayToken,
  environment: { [agentDir]: "{{home}}" },
  files: {
    "models.json": jsonKey({
      providers: {
        [chatgptProvider]: {
          baseUrl: "{{baseUrl}}",
          apiKey: placeholder,
          headers: { [GATEWAY_TOKEN_HEADER]: `$${gatewayToken}` },
        },
      },
    }),
    "settings.json": jsonKey({ cacheWarming: "off", transport: "sse" }),
  },
});

const apiKey = CredentialWiring.make({
  tokenVariable: "OPENAI_API_KEY",
  environment: {},
  files: {},
});

export const pi = HarnessDescriptor.make({
  id: Harness.make("pi"),
  label: "Pi",
  mark: piMark,
  worker: WorkerRequirements.make({
    install: [],
    versions: [],
    login: { mounted: [], seeded: [] },
    credential: Option.some(
      HarnessCredential.make({
        slotPath: "/v1",
        home: Option.some(agentDir),
        gateway: CredentialWiring.make({ tokenVariable: gatewayToken, environment: {}, files: {} }),
        gatewaySubscription: Option.some(subscription),
        apiKey,
        cloudflare: apiKey,
        hosts: [],
      }),
    ),
  }),
  providers: [openai, anthropic, google],
  capabilities: [
    CapabilityProfile.make({
      placements: ["orchestrator"],
      credentials: ["host-login", "gateway", "gateway-subscription", "gateway-api-key"],
      supported: [
        "resume-session",
        "steer",
        "interrupt",
        "token-usage",
        "usine-tools",
        "closed-tools",
        "cost-usd",
        "model-check",
        "structured-output",
        "ephemeral",
      ],
      lacking: [
        Lacking.make({
          capability: "plan-windows",
          reason: "Pi does not report subscription rate windows",
        }),
      ],
    }),
    CapabilityProfile.make({
      placements: ["local"],
      credentials: ["host-login"],
      supported: [
        "resume-session",
        "steer",
        "interrupt",
        "token-usage",
        "usine-tools",
        "closed-tools",
        "cost-usd",
        "model-check",
        "structured-output",
        "ephemeral",
      ],
      lacking: [
        Lacking.make({
          capability: "plan-windows",
          reason: "Pi does not report subscription rate windows",
        }),
      ],
    }),
  ],
  placementReason: "Pi runs its tools in the orchestrator process and supports only local children",
  credentialReason:
    "Pi uses local host credentials for children and host or gateway credentials on the orchestrator",
  pools: [
    HarnessPool.make({ pool: apiKeys, routes: ["gateway-api-key"] }),
    ...Array.from(piLoginPools, ([provider, pool]) =>
      HarnessPool.make({
        pool,
        routes: provider === chatgptProvider ? ["gateway-subscription"] : [],
      }),
    ),
  ],
  prices: Option.none(),
  handoff: null,
});
