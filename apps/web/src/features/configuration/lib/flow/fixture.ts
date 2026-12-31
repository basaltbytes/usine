import { Environment } from "@usine/core/expression";
import { DeclaredLabel } from "@usine/core/label";
import { StreamName } from "@usine/core/plugin";
import { Project } from "@usine/core/project";
import { StreamView } from "@usine/api/configuration";
import { Result, Schema } from "effect";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { readFlowLoop, type FlowLoop } from "./model";

/**
 * The streams that the server serves: those of the bundled `github` and `schedule` plugins, one of a
 * plugin whose items have no labels, and one of a plugin whose events have labels but no item.
 */
export const flowStreams: ReadonlyArray<StreamView> = [
  ...capabilitiesFixture().streams,
  StreamView.make({
    name: StreamName.make("sentry.issue"),
    label: "Sentry issue",
    settingFields: [],
    environment: Environment.make({ types: [], variables: [] }),
    condition: "required",
    subject: "item",
    repository: "none",
    labels: false,
    pullRequest: false,
    backfill: false,
    loopKeys: ["ci"],
  }),
  StreamView.make({
    name: StreamName.make("ticket.opened"),
    label: "ticket",
    settingFields: [],
    environment: Environment.make({ types: [], variables: [] }),
    condition: "required",
    subject: "none",
    repository: "source",
    labels: true,
    pullRequest: false,
    backfill: false,
    loopKeys: [],
  }),
];

/**
 * Four loop files of project `usine` that pass an issue from `ready-for-agent` through review to
 * `ready-to-merge`, with frontmatter only and a one-line prompt.
 */
export const dogfoodLoopFiles = {
  "usine/start-dev": `---
trigger: { on: github.issue, label: ready-for-agent }
agent: developer
ci: { fix_loop: usine/act-on-findings, timeout_seconds: 1800 }
labels:
  on_start: { remove: [ready-for-agent], add: [agent-in-progress] }
  on_green:
    remove: [agent-in-progress]
    pull_request: { add: [ready-for-review] }
---
Implement the issue.
`,
  "usine/review-pr": `---
trigger: { on: github.pr, label: ready-for-review, without: [review-passed, ready-to-merge] }
agent: reviewer
labels:
  on_start: { remove: [ready-for-review] }
  outcomes:
    passed: { when: No finding blocks the merge., add: [ready-to-merge], remove: [agent-review-findings] }
    findings: { when: A finding blocks the merge., add: [agent-review-findings] }
    head-moved: { when: The pull request has a newer head than the one reviewed., charge: false, add: [ready-for-review] }
---
Review the pull request.
`,
  "usine/act-on-findings": `---
trigger: { on: github.pr, label: agent-review-findings }
agent: developer
ci: { fix_loop: usine/act-on-findings, timeout_seconds: 1800 }
labels:
  on_start: { remove: [agent-review-findings] }
  on_green: { add: [ready-for-review] }
  outcomes:
    nothing-to-fix: { when: Each finding has an answer and nothing was pushed., add: [ready-for-review] }
  on_question: { add: [agent-review-findings] }
---
Address the review findings.
`,
  "usine/rebase-pr": `---
trigger: { on: github.pr, label: [ready-to-merge, ready-for-review], if: item.mergeable == "CONFLICTING" }
agent: finisher
labels:
  outcomes:
    rebased: { when: The pull request has the base branch merged in. }
    head-moved: { when: Someone pushed before the run began. }
  on_blocked: { remove: [ready-for-review, ready-to-merge] }
---
Merge the base branch into the pull request.
`,
} as const;

export type DogfoodLoop = keyof typeof dogfoodLoopFiles;

export const dogfoodLoopNames: ReadonlyArray<DogfoodLoop> = [
  "usine/start-dev",
  "usine/review-pr",
  "usine/act-on-findings",
  "usine/rebase-pr",
];

/** The form JSON of each dogfood loop, as the server reads its file. */
const dogfoodLoopValues = {
  "usine/start-dev": {
    name: "usine/start-dev",
    trigger: {
      on: "github.issue",
      label: ["ready-for-agent"],
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "Some",
      value: {
        fixLoop: "usine/act-on-findings",
        timeoutSeconds: 1800,
      },
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "Some",
      value: {
        onStart: {
          add: ["agent-in-progress"],
          remove: ["ready-for-agent"],
        },
        onGreen: {
          add: [],
          remove: ["agent-in-progress"],
          pullRequest: {
            add: ["ready-for-review"],
            remove: [],
          },
        },
      },
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "developer",
    body: "Implement the issue.\n",
  },
  "usine/review-pr": {
    name: "usine/review-pr",
    trigger: {
      on: "github.pr",
      label: ["ready-for-review"],
      without: ["review-passed", "ready-to-merge"],
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "None",
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "Some",
      value: {
        onStart: {
          add: [],
          remove: ["ready-for-review"],
        },
        outcomes: {
          passed: {
            when: "No finding blocks the merge.",
            add: ["ready-to-merge"],
            remove: ["agent-review-findings"],
          },
          findings: {
            when: "A finding blocks the merge.",
            add: ["agent-review-findings"],
            remove: [],
          },
          "head-moved": {
            when: "The pull request has a newer head than the one reviewed.",
            charge: false,
            add: ["ready-for-review"],
            remove: [],
          },
        },
      },
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "reviewer",
    body: "Review the pull request.\n",
  },
  "usine/act-on-findings": {
    name: "usine/act-on-findings",
    trigger: {
      on: "github.pr",
      label: ["agent-review-findings"],
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "Some",
      value: {
        fixLoop: "usine/act-on-findings",
        timeoutSeconds: 1800,
      },
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "Some",
      value: {
        onStart: {
          add: [],
          remove: ["agent-review-findings"],
        },
        onQuestion: {
          add: ["agent-review-findings"],
          remove: [],
        },
        onGreen: {
          add: ["ready-for-review"],
          remove: [],
        },
        outcomes: {
          "nothing-to-fix": {
            when: "Each finding has an answer and nothing was pushed.",
            add: ["ready-for-review"],
            remove: [],
          },
        },
      },
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "developer",
    body: "Address the review findings.\n",
  },
  "usine/rebase-pr": {
    name: "usine/rebase-pr",
    trigger: {
      on: "github.pr",
      if: 'item.mergeable == "CONFLICTING"',
      label: ["ready-to-merge", "ready-for-review"],
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "None",
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "Some",
      value: {
        onBlocked: {
          add: [],
          remove: ["ready-for-review", "ready-to-merge"],
        },
        outcomes: {
          rebased: {
            when: "The pull request has the base branch merged in.",
            add: [],
            remove: [],
          },
          "head-moved": {
            when: "Someone pushed before the run began.",
            add: [],
            remove: [],
          },
        },
      },
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "finisher",
    body: "Merge the base branch into the pull request.\n",
  },
} satisfies { readonly [L in DogfoodLoop]: Schema.JsonObject };

/** Returns the stored form JSON of the dogfood loop `name`. */
export const dogfoodLoopValue = (name: DogfoodLoop): Schema.JsonObject => dogfoodLoopValues[name];

/** Returns the fields that a loop on stream `on` must set beside a condition. */
const requiredFields = (on: string): Schema.JsonObject => {
  switch (on) {
    case "schedule":
      return { trigger: { on, if: "true", cron: "0 6 * * 1", tz: "UTC" } };
    case "sentry.issue":
      return { repository: { _tag: "Some", value: "basaltbytes/usine" } };
    default:
      return {};
  }
};

/** Returns the form JSON of a loop on stream `on` that declares no `labels`, with `fields`. */
export const unlabeledLoopValue = (
  name: string,
  on: string,
  fields: Schema.JsonObject = {},
): Schema.JsonObject => ({
  ...dogfoodLoopValue("usine/start-dev"),
  name,
  trigger: { on, if: "true" },
  ci: { _tag: "None" },
  labels: { _tag: "None" },
  ...requiredFields(on),
  ...fields,
});

/** A loop on tickets, which starts on a label that they carry and has no item to label. */
export const ticketLoopValue = unlabeledLoopValue("usine/answer-ticket", "ticket.opened", {
  trigger: { on: "ticket.opened", if: "true", label: ["needs-design"] },
});

/** A loop on a plugin's stream that hands the issue that its run opens to `start-dev`. */
export const triageErrorsValue = unlabeledLoopValue("usine/triage-errors", "sentry.issue", {
  outcomes: {
    real: { when: "The error is a defect in this repository, and you opened an issue for it." },
    noise: { when: "Nothing in this repository needs to change." },
  },
  effects: [
    {
      use: "github.labels",
      on: ["outcome.real"],
      with: { target: "opened_issue", add: ["ready-for-agent"] },
    },
  ],
});

/** Returns the loop that the Flow view reads from the form JSON `value`. */
export const flowLoopOf = (value: Schema.JsonObject): FlowLoop =>
  Result.getOrThrow(readFlowLoop(value, flowStreams));

export const dogfoodFlowLoop = (name: DogfoodLoop): FlowLoop => flowLoopOf(dogfoodLoopValue(name));

/** The lanes of project `usine` in board order, each with its one label and the label's color. */
const lanes = [
  ["Ready", "ready-for-agent", "1f883d"],
  ["In progress", "agent-in-progress", "fbca04"],
  ["Review", "ready-for-review", "0e8a16"],
  ["Findings", "agent-review-findings", "d73a4a"],
  ["Passed", "review-passed", null],
  ["Merge", "ready-to-merge", "5319e7"],
] as const;

export const dogfoodProjectJson = {
  id: "usine",
  name: "Usine",
  repositories: ["basaltbytes/usine"],
  lanes: lanes.map(([name, label]) => ({ name, sources: [{ label }] })),
};

/**
 * The labels that project `usine` declares: one per lane, and `needs-design`, which is in no lane
 * and no loop.
 */
export const dogfoodLabelsJson = [
  ...lanes.map(([, name, color]) => (color === null ? { name } : { name, color })),
  { name: "needs-design", color: "c5def5", description: "Waits for a design decision" },
];

/** Project `usine` as the configuration view shows it: with its declared labels. */
export const dogfoodProjectViewJson = { ...dogfoodProjectJson, labels: dogfoodLabelsJson };

export const dogfoodProject = () => Schema.decodeUnknownSync(Project)(dogfoodProjectJson);

export const dogfoodLabels = () =>
  Schema.decodeSync(Schema.Array(DeclaredLabel))(dogfoodLabelsJson);
