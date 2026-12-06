import { expect, it } from "vitest";
import { Result } from "effect";
import { entityKey } from "./entities";
import { formText, readForm, withField } from "./forms";

const ciPolicy = "ci: { fix_loop: widgets/fix, timeout_seconds: 3600 }\n";

it.each([
  { priority: "10", ci: "" },
  { priority: "-1", ci: ciPolicy },
  { priority: "'item.tick.cron == \"0 9 * * *\" ? -1 : 0'", ci: ciPolicy },
])(
  "preserves priority $priority and CI policy '$ci' when switching between form and text",
  ({ priority, ci }) => {
    const key = entityKey("loop", "daily-check");
    const text =
      '---\ntrigger: { on: schedule, cron: "0 9 * * *", tz: Europe/Paris, if: "item.tick.cron != unknown" }\nagent: developer\nselector: { repos: [acme/project], tags: [app] }\napproval: required\nstep: inspect\nmax_cycles: 7\npermissions: read\npriority: 10\n---\n# Inspect\nReview {{ repo.name }} at {{ item.tick.scheduledAt }}.\n';
    const draft = readForm(key, text.replace("priority: 10", `${ci}priority: ${priority}`));
    expect(Result.isSuccess(draft)).toBe(true);
    if (Result.isFailure(draft)) return;
    const exported = formText(key, draft.success);
    expect(exported).toContain("max_cycles: 7");
    expect(exported).toContain("priority:");
    expect(exported).not.toContain("outcomes");
    expect(readForm(key, exported)).toEqual(draft);
  },
);

it("preserves project repository order and lanes through form/text edits", () => {
  const key = entityKey("project", "product");
  const draft = readForm(
    key,
    "id: product\nname: Product\nrepositories: [acme/api, acme/web]\nlanes: [{ name: Ready, sources: [{ label: ready }] }]\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  expect(readForm(key, formText(key, draft.success))).toEqual(draft);
});

it.each([
  { outcomeLabels: [], written: undefined },
  { outcomeLabels: ["review"], written: "outcome_labels:\n  - review" },
])(
  "writes the stored outcome labels $outcomeLabels of an earlier version as $written",
  ({ outcomeLabels, written }) => {
    const exported = formText(entityKey("loop", "implement"), {
      name: "implement",
      trigger: { on: "issue", if: "true" },
      agent: "developer",
      outcomeLabels,
      body: "Implement the issue.",
    });
    expect(exported).not.toContain("outcomeLabels");
    if (written === undefined) expect(exported).not.toContain("outcome_labels");
    else expect(exported).toContain(written);
  },
);

it("preserves named outcomes when editing another field in a PR loop", () => {
  const key = entityKey("loop", "review-pr");
  const draft = readForm(
    key,
    "---\ntrigger: { on: pr, if: 'true' }\nagent: reviewer\nlabels:\n  outcomes:\n    passed: { when: No blocking finding., add: [ready-to-merge] }\n    findings: { when: A blocking finding., add: [agent-review-findings] }\n---\nReview the pull request.\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  const edited = withField(draft.success, "maxCycles", 5);
  const exported = formText(key, edited);
  expect(exported).toContain("outcomes:");
  expect(exported).toContain("findings:");
  expect(readForm(key, exported)).toEqual(Result.succeed(edited));
});

it("preserves declared label changes when editing another field in an issue loop", () => {
  const key = entityKey("loop", "implement");
  const draft = readForm(
    key,
    "---\ntrigger: { on: issue, if: 'true' }\nagent: developer\nlabels:\n  on_start: { remove: [ready-for-agent], add: [agent-in-progress] }\n  on_question: { add: [ready-for-agent] }\n---\nImplement the issue.\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  const edited = withField(draft.success, "maxCycles", 5);
  const exported = formText(key, edited);
  expect(exported).toContain("on_start:");
  expect(exported).toContain("on_question:");
  expect(exported).not.toContain("onStart");
  expect(readForm(key, exported)).toEqual(Result.succeed(edited));
});

it("preserves labels.on_green and its pull request change when editing another field", () => {
  const key = entityKey("loop", "implement");
  const draft = readForm(
    key,
    "---\ntrigger: { on: issue, if: 'true' }\nagent: developer\nci: { fix_loop: widgets/fix, timeout_seconds: 3600 }\nlabels:\n  on_green:\n    remove: [agent-in-progress]\n    pull_request: { add: [ready-for-review] }\n---\nImplement the issue.\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  const edited = withField(draft.success, "maxCycles", 5);
  const exported = formText(key, edited);
  expect(exported).toContain("on_green:");
  expect(exported).toContain("pull_request:");
  expect(exported).not.toContain("onGreen");
  expect(exported).not.toContain("pullRequest");
  expect(readForm(key, exported)).toEqual(Result.succeed(edited));
});

it("preserves an agent's decision brain through form/text edits", () => {
  const key = entityKey("agent", "developer");
  const draft = readForm(
    key,
    "---\nharness: codex\nmodel: gpt-5.6-sol\neffort: high\ndecision:\n  model: gpt-5.6-terra\n  effort: low\n---\nImplement the issue.\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  expect(readForm(key, formText(key, draft.success))).toEqual(draft);
  const removed = withField(draft.success, "decision", undefined);
  expect(formText(key, removed)).not.toContain("decision:");
});

it("writes a pull request loop's check run and drops a cleared one", () => {
  const key = entityKey("loop", "walkthrough");
  const draft = readForm(
    key,
    "---\ntrigger: { on: pr, if: 'true' }\nagent: developer\npermissions: read\ncheck: usine/walkthrough\n---\nWrite the walkthrough.\n",
  );
  expect(Result.isSuccess(draft)).toBe(true);
  if (Result.isFailure(draft)) return;
  const exported = formText(key, draft.success);
  expect(exported).toContain("check: usine/walkthrough");
  expect(readForm(key, exported)).toEqual(draft);

  const cleared = formText(key, withField(draft.success, "check", { _tag: "None" }));
  expect(cleared).not.toContain("check:");
});
