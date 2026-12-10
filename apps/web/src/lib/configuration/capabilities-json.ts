/** A one-square mark that stands in for a harness's mark, which the server serves. */
const placeholderMark = {
  light: { viewBox: [0, 0, 24, 24], paths: [{ d: "M0 0H24V24H0Z", fill: "#111111" }] },
  dark: "light",
} as const;

const repoContext = {
  name: "RepoContext",
  fields: [
    { name: "name", type: "string", nullable: false },
    { name: "owner", type: "string", nullable: false },
    { name: "url", type: "string", nullable: false },
  ],
} as const;

const actor = {
  name: "Actor",
  fields: [{ name: "login", type: "string", nullable: false }],
} as const;

const labels = [
  { name: "Label", fields: [{ name: "name", type: "string", nullable: false }] },
  {
    name: "Labels",
    fields: [
      { name: "totalCount", type: "int", nullable: false },
      { name: "nodes", type: "list<Label>", nullable: false },
    ],
  },
] as const;

/**
 * The configuration capabilities as a server of this version answers them, as JSON. Each list has
 * the entries that the tests read; each stream's CEL environment has a subset of the server's
 * payload fields.
 */
export const capabilitiesJson = {
  harnesses: ["claude", "codex", "pi", "opencode"],
  harnessDetails: [
    {
      id: "claude",
      label: "Claude Code",
      handoff: { command: "claude --resume", homeVariable: null, gateway: true },
      mark: placeholderMark,
      ownTools: null,
    },
    {
      id: "codex",
      label: "Codex",
      handoff: { command: "codex resume --", homeVariable: "CODEX_HOME", gateway: false },
      mark: placeholderMark,
      ownTools:
        "Codex lists apply_patch, its code-mode exec and wait tools, and its MCP resource tools in every thread: its model catalog turns them on, and no thread setting short of replacing the catalog turns them off",
    },
    { id: "pi", label: "Pi", handoff: null, mark: placeholderMark, ownTools: null },
    { id: "opencode", label: "OpenCode", handoff: null, mark: placeholderMark, ownTools: null },
  ],
  supervisorHarnesses: ["claude", "codex", "pi"],
  efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  pools: [
    { id: "apiKeys", label: "API keys", billing: "metered", windows: "none" },
    { id: "claudePlan", label: "Claude plan", billing: "plan", windows: "separately" },
    { id: "chatgptPlan", label: "ChatGPT plan", billing: "plan", windows: "together" },
  ],
  formKinds: ["binding", "project", "agent", "loop", "worker", "repository", "settings"],
  streams: [
    {
      name: "issue",
      label: "Issues",
      pullRequests: false,
      labels: true,
      settings: [],
      environment: {
        types: [
          repoContext,
          actor,
          {
            name: "LabelActor",
            fields: [
              { name: "login", type: "string", nullable: false },
              { name: "type", type: "string", nullable: false },
            ],
          },
          {
            name: "LabelEvent",
            fields: [
              { name: "actor", type: "LabelActor", nullable: true },
              { name: "createdAt", type: "string", nullable: false },
            ],
          },
          ...labels,
          {
            name: "IssuePayload",
            fields: [
              { name: "number", type: "int", nullable: false },
              { name: "title", type: "string", nullable: false },
              { name: "body", type: "string", nullable: false },
              { name: "url", type: "string", nullable: false },
              { name: "state", type: "string", nullable: false },
              { name: "author", type: "Actor", nullable: true },
              { name: "labels", type: "Labels", nullable: false },
              { name: "labelEvents", type: "map<string,LabelEvent>", nullable: false },
            ],
          },
        ],
        variables: [
          { name: "repo", type: "RepoContext" },
          { name: "item", type: "IssuePayload" },
        ],
      },
    },
    {
      name: "pr",
      label: "Pull requests",
      pullRequests: true,
      labels: true,
      settings: [],
      environment: {
        types: [
          repoContext,
          actor,
          ...labels,
          {
            name: "PullRequestPayload",
            fields: [
              { name: "number", type: "int", nullable: false },
              { name: "title", type: "string", nullable: false },
              { name: "body", type: "string", nullable: false },
              { name: "url", type: "string", nullable: false },
              { name: "state", type: "string", nullable: false },
              { name: "isDraft", type: "bool", nullable: false },
              { name: "author", type: "Actor", nullable: true },
              { name: "labels", type: "Labels", nullable: false },
            ],
          },
        ],
        variables: [
          { name: "repo", type: "RepoContext" },
          { name: "item", type: "PullRequestPayload" },
        ],
      },
    },
    {
      name: "schedule",
      label: "Schedule",
      pullRequests: false,
      labels: false,
      settings: [
        {
          key: "cron",
          label: "Cron",
          help: "Five fields: minute, hour, day of month, month, day of week.",
          input: { _tag: "Text" },
          required: true,
          default: null,
        },
        {
          key: "tz",
          label: "Time zone",
          help: "An IANA time zone, such as Europe/Paris.",
          input: { _tag: "Text" },
          required: false,
          default: "UTC",
        },
      ],
      environment: {
        types: [
          repoContext,
          {
            name: "Tick",
            fields: [
              { name: "scheduledAt", type: "string", nullable: false },
              { name: "cron", type: "string", nullable: false },
              { name: "tz", type: "string", nullable: false },
            ],
          },
          { name: "SchedulePayload", fields: [{ name: "tick", type: "Tick", nullable: false }] },
        ],
        variables: [
          { name: "repo", type: "RepoContext" },
          { name: "item", type: "SchedulePayload" },
        ],
      },
    },
  ],
  workerKinds: ["local", "exe.dev", "ssh", "cloudflare"],
  keyedProviders: [
    { id: "anthropic", label: "Anthropic" },
    { id: "openai", label: "OpenAI" },
    { id: "opencode-go", label: "OpenCode Go" },
  ],
} as const;
