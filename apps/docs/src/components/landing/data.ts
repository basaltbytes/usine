// What the landing page shows: a snapshot of the instance that works on basaltbytes/usine, read on
// 2026-12-06. Task titles, durations, tokens and costs are the ones its Tasks page reported that day.

const labelColors = new Map(
  Object.entries({
    "ready-for-agent": "#a6e3a1",
    "agent-in-progress": "#f9e2af",
    "ready-for-review": "#89b4fa",
    "agent-review-findings": "#f38ba8",
    "ready-to-merge": "#cba6f7",
    "review-passed": "#cdd6f4",
    "needs-walkthrough": "#74c7ec",
  }),
);

/** Returns the color of a label of the dogfood project, or a neutral one for a label it lacks. */
export const labelColorOf = (name: string): string => labelColors.get(name) ?? "#a6adc8";

type Task = {
  ref: string;
  kind: "issue" | "pr";
  title: string;
  ago: string;
  loop: string;
  runs: number;
  pr: string | null;
  elapsed: string;
  tokens: string;
  cost: string;
};

export const tasks: Task[] = [
  {
    ref: "#1600",
    kind: "pr",
    title:
      "Web: walkthrough at full width, section list on the right, picker beside the tabs, live pull request state",
    ago: "3h ago",
    loop: "walkthrough",
    runs: 1,
    pr: null,
    elapsed: "4 min",
    tokens: "70.6K",
    cost: "$0.70",
  },
  {
    ref: "#1598",
    kind: "issue",
    title: "Walkthroughs: load file content on demand instead of storing it in the payload",
    ago: "3h ago",
    loop: "start-dev",
    runs: 7,
    pr: "#1599",
    elapsed: "2 h 1 min",
    tokens: "1.2M",
    cost: "$16.08",
  },
  {
    ref: "#1353",
    kind: "issue",
    title: "Operator operation: merge a pull request, with the checks the overseer makes by hand",
    ago: "8h ago",
    loop: "start-dev",
    runs: 12,
    pr: "#1591",
    elapsed: "4 h 28 min",
    tokens: "4.1M",
    cost: "$50.21",
  },
  {
    ref: "#1589",
    kind: "pr",
    title: "Retention for step output bodies",
    ago: "8h ago",
    loop: "act-on-findings",
    runs: 8,
    pr: null,
    elapsed: "2 h 19 min",
    tokens: "1.2M",
    cost: "$20.56",
  },
  {
    ref: "#1588",
    kind: "pr",
    title: "Save walkthrough review marks per member",
    ago: "15h ago",
    loop: "review-pr",
    runs: 3,
    pr: null,
    elapsed: "1 h 6 min",
    tokens: "815.1K",
    cost: "$11.03",
  },
  {
    ref: "#1585",
    kind: "pr",
    title: "Show step outputs on the task page, with the walkthrough rendered in the task",
    ago: "18h ago",
    loop: "review-pr",
    runs: 5,
    pr: null,
    elapsed: "1 h 52 min",
    tokens: "1.3M",
    cost: "$13.58",
  },
  {
    ref: "#1584",
    kind: "pr",
    title: "Walkthrough loop: a usine check run per run of a loop that sets check",
    ago: "18h ago",
    loop: "act-on-findings",
    runs: 6,
    pr: null,
    elapsed: "1 h 33 min",
    tokens: "1.1M",
    cost: "$16.00",
  },
  {
    ref: "#1573",
    kind: "pr",
    title: "Web: edit loops and labels in the Flow view, and group the menu by project",
    ago: "1d ago",
    loop: "review-pr",
    runs: 10,
    pr: null,
    elapsed: "5 h 6 min",
    tokens: "3.1M",
    cost: "$33.72",
  },
  {
    ref: "#1570",
    kind: "issue",
    title: "Configuration: a stored loop quarantined for outcome_labels can't be read back",
    ago: "2d ago",
    loop: "start-dev",
    runs: 6,
    pr: "#1572",
    elapsed: "1 h 32 min",
    tokens: "953.9K",
    cost: "$15.97",
  },
  {
    ref: "#1568",
    kind: "issue",
    title: "Web: flaky browser test “drops a trigger’s label lists” counts two save requests",
    ago: "2d ago",
    loop: "start-dev",
    runs: 2,
    pr: "#1571",
    elapsed: "49 min",
    tokens: "331.9K",
    cost: "$2.94",
  },
];

type Run = {
  phase: string;
  loop: string;
  verdict: string | null;
  agent: string;
  harness: string;
  model: string;
  at: string;
  took: string;
  text: string;
  /** Story stage at which the run appears, and the stage at which it is finished. */
  from: number;
  done: number;
};

// The runs of task #1598, oldest first, shortened from seven to five. `from` and `done` are the
// stages of the replay at which a run starts and ends.
export const runs: Run[] = [
  {
    phase: "Development",
    loop: "start-dev",
    verdict: null,
    agent: "developer",
    harness: "claude",
    model: "claude-opus-5-5 high",
    at: "6 Dec 12:21",
    took: "48 min",
    text: "I implemented issue #1598 on walkthrough-blobs-1598 and opened pull request #1599. CI passes on 668d1071.",
    from: 2,
    done: 3,
  },
  {
    phase: "Review · 1st pass",
    loop: "review-pr",
    verdict: "Findings",
    agent: "reviewer",
    harness: "claude",
    model: "claude-opus-5-5 high",
    at: "6 Dec 13:27",
    took: "21 min",
    text: "I posted the review on #1599 at 668d1071 with one blocking finding: a cached blob is served before the project access check runs.",
    from: 3,
    done: 4,
  },
  {
    phase: "Findings",
    loop: "act-on-findings",
    verdict: null,
    agent: "developer",
    harness: "claude",
    model: "claude-opus-5-5 high",
    at: "6 Dec 13:48",
    took: "8 min",
    text: "I fixed the one open finding on pull request #1599 and pushed the fix as d30da85b to walkthrough-blobs-1598.",
    from: 4,
    done: 5,
  },
  {
    phase: "Review · 2nd pass",
    loop: "review-pr",
    verdict: "Passed",
    agent: "reviewer",
    harness: "claude",
    model: "claude-opus-5-5 high",
    at: "6 Dec 14:04",
    took: "20 min",
    text: "I posted the second review of pull request #1599 at d30da85b, and it has no blocking finding. GitHub reports the pull request as MERGEABLE.",
    from: 5,
    done: 6,
  },
  {
    phase: "Merge",
    loop: "walkthrough",
    verdict: null,
    agent: "developer",
    harness: "claude",
    model: "claude-opus-5-5 high",
    at: "6 Dec 14:24",
    took: "4 min",
    text: "I wrote the walkthrough for pull request #1599 at d30da85b. balade check passes and the step output is written.",
    from: 6,
    done: 6,
  },
];

/**
 * The tasks done from 7 November to 6 December 2026, from `GET /api/statistics?window=30d`: for each
 * task, the days since the window started and the minutes it took.
 */
export const taskPoints: ReadonlyArray<readonly [day: number, minutes: number]> = (
  "3.05,180 3.2,174 3.31,136 3.4,103 3.47,333 3.53,52 3.55,94 3.59,11 3.63,111 3.66,85 3.72,328 3.9,301 3.92,12 3.93,35 4.04,158 4.35,402 4.4,10 4.43,115 4.44,30 4.45,36 4.45,150 4.46,80 4.47,91 4.49,57 4.5,102 4.53,254 4.53,238 4.55,271 4.57,148 4.57,184 4.59,346 4.61,335 4.63,369 4.63,357 4.64,23 4.65,425 4.69,125 4.73,70 4.92,349 4.96,522 4.99,447 5,361 5.08,568 5.16,752 5.18,645 5.19,147 5.21,178 5.21,67 5.22,192 5.24,485 " +
  "5.26,146 5.31,744 5.35,499 5.36,171 5.38,420 5.45,242 5.47,338 5.47,340 5.56,682 5.63,680 5.78,208 5.81,641 5.89,110 5.91,809 5.96,154 6.03,254 6.07,315 6.09,339 6.14,329 6.27,76 6.4,258 6.4,779 6.41,804 6.43,741 6.45,545 6.69,231 6.76,787 6.83,563 7.33,1214 7.39,1100 7.4,1259 7.67,1212 11.89,158 11.95,80 12.11,304 12.52,157 12.91,86 12.91,139 12.96,291 12.97,8146 13.04,176 13.05,186 13.05,200 13.92,116 14.43,205 14.5,819 15.03,184 15.13,311 15.16,164 15.17,374 " +
  "15.24,127 15.26,135 15.27,191 15.31,123 15.38,269 15.4,157 17.4,107 17.44,3048 17.86,141 19.4,5756 19.55,6104 19.61,6057 19.82,38 19.82,48 19.86,42 19.88,77 20.28,130 20.81,92 20.81,202 20.85,815 21.29,117 21.5,859 21.5,109 21.67,136 21.7,181 21.7,231 21.75,197 21.78,110 21.78,272 21.79,366 21.85,139 21.87,105 22.31,86 22.37,697 22.39,737 22.5,908 22.53,234 22.66,194 22.77,149 23.36,30 23.38,76 23.39,97 23.4,65 23.46,63 23.48,82 23.48,20 23.49,130 23.5,22 23.52,52 23.53,276 " +
  "23.54,71 23.58,75 23.61,112 23.61,45 23.66,121 23.73,10 23.78,66 23.79,72 23.79,30 23.9,46 23.96,243 24.53,84 24.57,1194 24.74,158 24.79,168 25.23,874 26.42,2202 26.43,36 26.5,2535 26.55,44 26.91,158 26.98,260 27.08,234 27.13,68 27.19,164 27.25,54 27.29,109 27.82,819 28.99,121 28.99,109 29.28,74 29.34,440 29.38,528 29.51,1 29.56,139"
)
  .split(" ")
  .map((pair) => {
    const [day, minutes] = pair.split(",").map(Number);
    return [day, minutes] as const;
  });

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Colors YAML lines: keys, then values. A line without a key continues the value above it. */
export const yamlHtml = (lines: ReadonlyArray<string>): string =>
  lines
    .map((line) => {
      const match = /^(\s*(?:- )?)([A-Za-z_-]+)(:)(.*)$/u.exec(line);
      const html =
        line === "---"
          ? `<span class="c">---</span>`
          : match === null
            ? `<span class="v">${escapeHtml(line)}</span>`
            : `${match[1]}<span class="k">${match[2]}</span>${match[3]}<span class="v">${escapeHtml(match[4])}</span>`;
      return `<span class="ln">${html}</span>`;
    })
    .join("\n");

/** Colors prompt lines: the `{{ }}` expressions that usine renders for each item. */
export const proseHtml = (lines: ReadonlyArray<string>): string =>
  lines
    .map(
      (line) =>
        `<span class="ln">${escapeHtml(line).replace(/\{\{[^}]+\}\}/gu, (m) => `<span class="t">${m}</span>`)}</span>`,
    )
    .join("\n");
