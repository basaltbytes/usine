import { AttemptId } from "@usine/core/attempt";
import { ItemNumber } from "@usine/core/item";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName, StepOutputType } from "@usine/core/step/output";
import {
  TaskItemView,
  TaskOutputView,
  TaskPullRequestState,
  TaskView,
} from "@usine/orchestrator/operator";
import { Array as EffectArray, type Schema } from "effect";
import { fullTask, taskRepository } from "~/lib/tasks/fixture";

/** The head of pull request #42 in `walkthroughTask`. */
export const walkthroughHead = CommitSha.make("a".repeat(40));
/** The commit of the walkthrough that `walkthroughTask` marks stale. */
export const staleCommit = CommitSha.make("e".repeat(40));

const paragraphs = (topic: string) =>
  Array.from({ length: 12 }, (_, index) => ({
    p: [`${topic}, paragraph ${index + 1}: the reader keeps one page of entries at a time.`],
  }));

const payloadFields = (title: string, head: string, pin = head, distance = 0) => ({
  format: 1,
  walkthrough: 1,
  title,
  commit: pin,
  headDistance: distance,
  lang: "en",
  meta: { area: "reader" },
  pr: {
    number: 42,
    url: `https://github.com/${taskRepository}/pull/42`,
    author: "usine-bot",
    state: "open",
    base: "b".repeat(40),
    head,
    commits: 2,
    stats: { files: 1, additions: 3, deletions: 1 },
  },
  files: [],
  nav: [
    { kind: "section", label: "Overview", ref: "overview" },
    { kind: "section", label: "Details", ref: "details" },
    { kind: "section", label: "Notes", ref: "notes" },
  ],
  sections: [
    {
      id: "overview",
      title: "Overview",
      hash: "1",
      blocks: [{ b: "md", nodes: paragraphs("Overview") }],
    },
    {
      id: "details",
      title: "Details",
      hash: "2",
      blocks: [{ b: "md", nodes: paragraphs("Details") }],
    },
    {
      id: "notes",
      title: "Notes",
      hash: "3",
      blocks: [{ b: "md", nodes: paragraphs("Notes") }],
    },
  ],
  errors: [],
  sourcePath: ".balade/reader.md",
});

/**
 * Returns a walkthrough of pull request #42 with sections `overview`, `details`, and `notes`, compiled
 * against `head`. Its source was written at `pin`, `distance` commits before `head`.
 */
export const walkthroughPayload = (
  title: string,
  head: string,
  pin = head,
  distance = 0,
): Schema.Json => payloadFields(title, head, pin, distance);

/**
 * The content of a stored walkthrough output, as the walkthrough loop writes it: the compiled
 * payload of `walkthroughPayload` beside its Markdoc source.
 */
export const walkthroughContent = (
  title: string,
  head: string,
  pin = head,
  distance = 0,
): Schema.Json => ({
  payload: walkthroughPayload(title, head, pin, distance),
  source: `# ${title}\n`,
});

const hostileText = `<script>window.hostileRan = true</script><img src="https://evil.example/text.png" onerror="window.hostileRan = true"><a href="javascript:window.hostileRan = true">link</a> ![remote](https://evil.example/markdown.png)`;

/**
 * Returns a compiled walkthrough whose every text is hostile: script tags, event-handler
 * attributes, `javascript:` links, mermaid HTML labels, and remote images. Its first diagram has
 * HTML labels, and its second has none and click callbacks.
 */
export const hostileWalkthroughPayload = (): Schema.Json => ({
  ...payloadFields(hostileText, "a".repeat(40)),
  meta: { [hostileText]: hostileText },
  nav: [
    { kind: "section", label: hostileText, ref: "overview" },
    { kind: "group", label: hostileText, children: [] },
  ],
  files: [
    {
      path: `src/<img src="https://evil.example/path.png" onerror="window.hostileRan = true">.ts`,
      status: "M",
      additions: 1,
      deletions: 1,
      why: hostileText,
      hash: "3",
      lang: "html",
      diff: {
        unified: `@@ -1 +1 @@\n-${hostileText}\n+${hostileText}`,
        oldContent: hostileText,
        newContent: hostileText,
      },
    },
  ],
  sections: [
    {
      id: "overview",
      title: hostileText,
      icon: "javascript:window.hostileRan = true",
      hash: "1",
      blocks: [
        {
          b: "md",
          nodes: [{ p: [hostileText, { c: hostileText }, { m: hostileText }] }, { h: hostileText }],
        },
        { b: "callout", tone: "warn", body: [hostileText] },
        {
          b: "mermaid",
          source: [
            "flowchart TD",
            `  A["<img src='https://evil.example/mermaid.png' onerror='window.hostileRan = true'>"] --> B["<a href='javascript:window.hostileRan = true'>B</a>"]`,
            `  B --> C["<script>window.hostileRan = true</script>"]`,
          ].join("\n"),
        },
        {
          b: "mermaid",
          source: [
            "flowchart TD",
            "  A[Start] --> B[Next]",
            "  click A call hostile()",
            `  click B href "javascript:window.hostileRan = true"`,
          ].join("\n"),
        },
        { b: "fence", lang: "html", source: hostileText },
        {
          b: "code",
          file: "src/reader.ts",
          from: 1,
          to: 1,
          lang: "html",
          view: "plain",
          lines: [hostileText],
          changed: [1],
        },
        { b: "evil/kind", html: hostileText, src: "https://evil.example/preset.png" },
      ],
    },
  ],
  errors: [
    { code: "hostile", message: hostileText, reference: "javascript:window.hostileRan = true" },
  ],
});

/**
 * The view of a stored walkthrough of pull request #42 that `run` wrote at `commit`, whose content
 * output retention removed at `prunedAt` when it isn't null.
 */
export const walkthroughOutput = (
  run: string,
  commit: CommitSha,
  createdAt: string,
  stale: boolean,
  prunedAt: string | null = null,
) =>
  TaskOutputView.make({
    runId: RunId.make(run),
    attemptId: AttemptId.make(`${run}/1`),
    name: StepOutputName.make("walkthrough"),
    type: StepOutputType.make("balade.walkthrough"),
    commit,
    size: 2048,
    createdAt,
    prunedAt,
    item: ItemNumber.make(42),
    pullRequest: ItemNumber.make(42),
    stale,
  });

/**
 * Returns the full task with pull request #42 at `walkthroughHead`, and `outputs`, newest first.
 */
export const walkthroughTask = (outputs: ReadonlyArray<TaskOutputView>) => {
  const task = fullTask();
  return TaskView.make({
    ...task,
    items: EffectArray.map(task.items, (item) =>
      TaskItemView.make({
        ...item,
        pullRequest:
          item.kind === "pr"
            ? TaskPullRequestState.make({
                base: CommitSha.make("b".repeat(40)),
                head: walkthroughHead,
                checks: "SUCCESS",
                review: null,
              })
            : null,
      }),
    ),
    outputs,
  });
};
