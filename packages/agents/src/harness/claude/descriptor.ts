import { Harness } from "@usine/core/agent/brain";
import { BillingPool, PoolDescriptor } from "@usine/core/agent/pool";
import { anthropic } from "@usine/core/agent/provider";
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

/** The Claude subscription. Claude Code reports its five-hour and weekly windows one at a time. */
export const claudePlan = PoolDescriptor.make({
  id: BillingPool.make("claudePlan"),
  label: "Claude plan",
  billing: "plan",
  windows: "separately",
});

export const claudeToolNameRule = (group: string) => ({
  maxLength: 64 - `mcp__${group}__`.length,
  reserved: new Set<string>(),
});

/** What Claude Code can do with a subscription, or its own login. */
const planCapabilities = {
  supported: [
    "resume-session",
    "steer",
    "interrupt",
    "token-usage",
    "usine-tools",
    "closed-tools",
    "cost-usd",
    "plan-windows",
    "structured-output",
    "ephemeral",
  ],
  lacking: [
    Lacking.make({
      capability: "model-check",
      reason: "Claude Code checks the model when the first request starts",
    }),
  ],
} satisfies Pick<CapabilityProfile, "supported" | "lacking">;

export const claude = HarnessDescriptor.make({
  id: Harness.make("claude"),
  label: "Claude Code",
  mark: Option.getOrNull(anthropic.mark),
  worker: WorkerRequirements.make({
    sessionDirectory: Option.some(".claude/projects"),
    install: [{ name: "@anthropic-ai/claude-code", version: "2.1.354" }],
    versions: [],
    minimumVersion: Option.some("2.1.311"),
    login: {
      environment: [
        "CLAUDE_CONFIG_DIR",
        "ENABLE_CLAUDEAI_MCP_SERVERS",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      ],
      mounted: [".claude/.credentials.json"],
      seeded: [".claude.json"],
      managed: true,
    },
    credential: Option.some(
      HarnessCredential.make({
        slotPath: "",
        home: Option.none(),
        gateway: CredentialWiring.make({
          tokenVariable: "ANTHROPIC_AUTH_TOKEN",
          environment: { ANTHROPIC_BASE_URL: "{{baseUrl}}" },
          files: {},
        }),
        apiKey: CredentialWiring.make({
          tokenVariable: "ANTHROPIC_API_KEY",
          environment: {},
          files: {},
        }),
        cloudflare: CredentialWiring.make({
          tokenVariable: "ANTHROPIC_API_KEY",
          environment: {
            ANTHROPIC_BASE_URL: "{{baseUrl}}",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
          files: {},
        }),
        hosts: ["api.anthropic.com", "platform.claude.com"],
      }),
    ),
  }),
  providers: [anthropic],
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
        "usine-tools",
        "closed-tools",
        "cost-usd",
        "structured-output",
        "ephemeral",
      ],
      lacking: [
        Lacking.make({
          capability: "model-check",
          reason: "Claude Code checks the model when the first request starts",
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
    HarnessPool.make({ pool: claudePlan, routes: ["gateway-subscription"] }),
  ],
  prices: Option.none(),
  handoff: ResumeCommand.make({ command: "claude --resume", homeVariable: null, gateway: true }),
});
