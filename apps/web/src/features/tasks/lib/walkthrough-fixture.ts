import { AttemptId } from "@usine/core/attempt";
import { PullRequestNumber } from "@usine/core/item";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName, StepOutputType } from "@usine/core/step/output";
import { TaskItemView, TaskOutputView, TaskPullRequestState, TaskView } from "@usine/api/task";
import { Array as EffectArray, Schema } from "effect";
import { fullTask, taskRepository } from "~/lib/tasks/fixture";
import { WalkthroughContent } from "./outputs";

const encodeContent = Schema.encodeSync(WalkthroughContent);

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
      // The task page leaves the viewer's header out, so the first section tells walkthroughs apart.
      title,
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
 * Returns the content of a stored walkthrough output, as the walkthrough loop writes it: the
 * compiled payload beside its Markdoc source. The walkthrough is of pull request #42 with sections
 * `overview`, `details`, and `notes`, compiled against `head`. Its source was written at `pin`,
 * `distance` commits before `head`.
 */
export const walkthroughContent = (
  title: string,
  head: string,
  pin = head,
  distance = 0,
): Schema.Json =>
  encodeContent({
    payload: payloadFields(title, head, pin, distance),
    source: `# ${title}\n`,
  });

/** The blob of `src/reader.ts` at the head of the walkthrough that `referencedWalkthroughContent` returns. */
export const readerBlob = "2".repeat(40);
/** The text of `readerBlob`: 30 lines, of which line 15 changed. */
export const readerText = Array.from(
  { length: 30 },
  (_, index) => `export const line${index + 1} = ${index + 1};\n`,
).join("");

/**
 * Returns the content of a stored walkthrough of pull request #42 at `head`, built without file
 * content: its section `overview` lists file `src/reader.ts`, which holds only the hunk that
 * changes line 15 and references both sides by blob SHA.
 */
export const referencedWalkthroughContent = (title: string, head: string): Schema.Json =>
  encodeContent({
    payload: {
      ...payloadFields(title, head),
      format: 2,
      sections: [
        {
          id: "overview",
          title: "Overview",
          hash: "1",
          blocks: [{ b: "files", paths: ["src/reader.ts"] }],
        },
      ],
      nav: [{ kind: "section", label: "Overview", ref: "overview" }],
      files: [
        {
          path: "src/reader.ts",
          status: "M",
          additions: 1,
          deletions: 1,
          hash: "4",
          lang: "typescript",
          diff: {
            unified: [
              "@@ -13,5 +13,5 @@",
              " export const line13 = 13;",
              " export const line14 = 14;",
              "-export const line15 = 0;",
              "+export const line15 = 15;",
              " export const line16 = 16;",
              " export const line17 = 17;",
              "",
            ].join("\n"),
            contentOmitted: "referenced",
            oldBlob: "1".repeat(40),
            newBlob: readerBlob,
          },
        },
      ],
    },
    source: `# ${title}\n`,
  });

const hostileText = `<script>window.hostileRan = true</script><img src="https://evil.example/text.png" onerror="window.hostileRan = true"><a href="javascript:window.hostileRan = true">link</a> ![remote](https://evil.example/markdown.png)`;

/**
 * Returns a compiled walkthrough whose every text is hostile: script tags, event-handler
 * attributes, `javascript:` links, mermaid HTML labels, and remote images. Its first diagram has
 * HTML labels, and its second has none and click callbacks. Its second file references its content
 * by blob SHA, from a path that is a remote URL.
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
    {
      path: `https://evil.example/<img src="https://evil.example/referenced.png">.ts`,
      status: "M",
      additions: 1,
      deletions: 1,
      why: hostileText,
      hash: "4",
      lang: "html",
      diff: {
        unified: `@@ -1 +1 @@\n-${hostileText}\n+${hostileText}`,
        contentOmitted: "referenced",
        oldBlob: "1".repeat(40),
        newBlob: "2".repeat(40),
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
        {
          b: "files",
          paths: [
            `src/<img src="https://evil.example/path.png" onerror="window.hostileRan = true">.ts`,
            `https://evil.example/<img src="https://evil.example/referenced.png">.ts`,
          ],
        },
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
    item: PullRequestNumber.make(42),
    pullRequest: PullRequestNumber.make(42),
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
