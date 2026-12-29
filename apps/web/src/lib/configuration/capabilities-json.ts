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
  harnesses: ["claude", "codex", "pi", "opencode", "antigravity"],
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
    {
      id: "antigravity",
      label: "Antigravity",
      handoff: { command: "agy --resume", homeVariable: null, gateway: false },
      mark: placeholderMark,
      ownTools:
        "Antigravity keeps its built-in workspace tools available in ACP sessions; no ACP session setting removes them",
    },
  ],
  supervisorHarnesses: ["claude", "codex", "pi", "antigravity"],
  efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  pools: [
    { id: "apiKeys", label: "API keys", billing: "metered", windows: "none" },
    { id: "claudePlan", label: "Claude plan", billing: "plan", windows: "separately" },
    { id: "chatgptPlan", label: "ChatGPT plan", billing: "plan", windows: "together" },
    { id: "antigravityPlan", label: "Antigravity plan", billing: "plan", windows: "none" },
  ],
  formKinds: ["binding", "project", "agent", "loop", "worker", "repository", "settings"],
  streams: [
    {
      name: "github.issue",
      label: "issue",
      settingFields: [],
      condition: "unless-labels",
      repository: "source",
      subject: "item",
      labels: true,
      pullRequest: false,
      backfill: true,
      loopKeys: ["labels", "ci"],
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
      name: "github.pr",
      label: "pull request",
      settingFields: [],
      condition: "unless-labels",
      repository: "source",
      subject: "item",
      labels: true,
      pullRequest: true,
      backfill: true,
      loopKeys: ["labels", "ci", "check"],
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
      label: "schedule",
      settingFields: [
        { key: "cron", label: "Cron", default: "0 9 * * *" },
        { key: "tz", label: "Time zone", default: "UTC" },
      ],
      condition: "required",
      repository: "source",
      subject: "none",
      labels: false,
      pullRequest: false,
      backfill: false,
      loopKeys: ["ci"],
      environment: {
        types: [
          repoContext,
          {
            name: "Tick",
            fields: [
              { name: "scheduledAt", type: "string", nullable: false },
              { name: "scheduledAtLocal", type: "string", nullable: false },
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
    { id: "google", label: "Google" },
    { id: "opencode-go", label: "OpenCode Go" },
  ],
} as const;
