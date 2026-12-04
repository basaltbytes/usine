import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import { flowCopy } from "~/features/configuration/strings";
import { draftValue, editDraft, rebaseDraft, type LoopDraft, type StoredLoop } from "./drafts";
import { labelEdit, type LoopEdit } from "./edits";
import { dogfoodFlowLoop, dogfoodLoopFiles, dogfoodLoopValue } from "./fixture";

const review = "usine/review-pr";

const entity = (value: Schema.JsonObject, number: number) =>
  ConfigurationEntityView.make({
    key: entityKey("loop", review),
    value,
    text: dogfoodLoopFiles[review],
    number: ConfigurationRevisionNumber.make(number),
  });

const stored: StoredLoop = {
  read: entity(dogfoodLoopValue(review), 7),
  loop: dogfoodFlowLoop(review),
};

const findings = {
  kind: "moment",
  moment: { kind: "outcome", outcome: OutcomeName.make("findings") },
  key: "add",
} as const;
const needsDesign = GitHubLabelName.make("needs-design");
const passed = OutcomeName.make("passed");
const approved = OutcomeName.make("approved");
const addToFindings = labelEdit(findings, needsDesign, true);
const removeFromFindings = labelEdit(findings, needsDesign, false);

const edited = (...edits: ReadonlyArray<LoopEdit>) =>
  edits.reduce<LoopDraft | null>(
    (draft, edit) => editDraft(draft ?? undefined, stored, edit),
    null,
  );

const Outcomes = Schema.Record(Schema.String, Schema.Json);

/** Returns review-pr as stored, with `outcomes` changed by another member, at revision 9. */
const newerOutcomes = (
  change: (outcomes: Schema.JsonObject) => Schema.JsonObject,
): ConfigurationEntityView => {
  const base = dogfoodLoopValue(review);
  const labels = Schema.decodeUnknownSync(Schema.Struct({ value: Outcomes }))(base.labels).value;
  const outcomes = Schema.decodeUnknownSync(Outcomes)(labels.outcomes);
  return entity(
    { ...base, labels: { _tag: "Some", value: { ...labels, outcomes: change(outcomes) } } },
    9,
  );
};

/** Returns the stored outcomes that saving `draft` writes. */
const savedOutcomes = (draft: LoopDraft | null) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ labels: Schema.Struct({ value: Schema.Struct({ outcomes: Outcomes }) }) }),
  )(draft === null ? null : draftValue(draft)).labels.value.outcomes;

const theirs = "Another member's text.";

const stale = (draft: LoopDraft | null): LoopDraft | undefined =>
  draft === null
    ? undefined
    : { ...draft, failure: { _tag: "Stale", loop: LoopName.make(review) } };

it("drops a draft whose edits undo every change", () => {
  expect(edited(addToFindings)).not.toBeNull();
  expect(edited(addToFindings, removeFromFindings)).toBeNull();
});

it("keeps a stale draft and its failure after edits, even one that undoes every change", () => {
  const draft = stale(edited(addToFindings));
  const undone = editDraft(draft, stored, removeFromFindings);
  expect(undone?.failure).toEqual({ _tag: "Stale", loop: review });
  expect(editDraft(undone ?? undefined, stored, addToFindings)?.failure).toEqual({
    _tag: "Stale",
    loop: review,
  });
});

it("clears a refusal other than stale on the next edit", () => {
  const draft = edited(addToFindings);
  const refused =
    draft === null
      ? undefined
      : {
          ...draft,
          failure: {
            _tag: "Invalid",
            loop: LoopName.make(review),
            message: "Invalid",
            problems: [],
          } as const,
        };
  expect(editDraft(refused, stored, removeFromFindings)).toBeNull();
});

it("applies a stale draft's edits to the newer revision and keeps the other member's changes", () => {
  const draft = edited(
    addToFindings,
    { _tag: "RemoveOutcome", name: OutcomeName.make("head-moved") },
    { _tag: "RenameOutcome", name: passed, to: approved },
  );
  if (draft === null) throw new Error("Expected a draft");
  const base = dogfoodLoopValue(review);
  const labels = Schema.decodeUnknownSync(
    Schema.Struct({ value: Schema.Record(Schema.String, Schema.Json) }),
  )(base.labels).value;
  const outcomes = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
    labels.outcomes,
  );
  // Another member raises the cycle limit, adds an outcome, and declares a blocked change.
  const newer = entity(
    {
      ...base,
      maxCycles: 5,
      labels: {
        _tag: "Some",
        value: {
          ...labels,
          onBlocked: { add: ["needs-design"], remove: [] },
          outcomes: {
            ...outcomes,
            "approved-elsewhere": { when: "Approved on GitHub.", add: [], remove: [] },
          },
        },
      },
    },
    9,
  );
  const rebased = rebaseDraft(stale(draft) ?? draft, newer);
  expect(rebased?.failure).toBeNull();
  expect(rebased?.read.number).toBe(9);
  expect(rebased === null ? null : draftValue(rebased)).toMatchObject({
    maxCycles: 5,
    labels: {
      _tag: "Some",
      value: {
        onBlocked: { add: ["needs-design"], remove: [] },
        outcomes: {
          approved: { when: "No finding blocks the merge.", add: ["ready-to-merge"] },
          findings: { add: ["agent-review-findings", "needs-design"] },
          "approved-elsewhere": { when: "Approved on GitHub." },
        },
      },
    },
  });
  expect(
    Object.keys(
      Schema.decodeUnknownSync(
        Schema.Struct({
          labels: Schema.Struct({
            value: Schema.Struct({ outcomes: Schema.Record(Schema.String, Schema.Json) }),
          }),
        }),
      )(rebased === null ? null : draftValue(rebased)).labels.value.outcomes,
    ),
  ).toEqual(["approved", "findings", "approved-elsewhere"]);
});

it("drops the draft when the newer revision already has its changes", () => {
  const draft = edited(addToFindings);
  if (draft === null) throw new Error("Expected a draft");
  expect(rebaseDraft(draft, { ...stored.read, value: draftValue(draft) })).toBeNull();
});

it("keeps the other member's description of an outcome that the draft renamed", () => {
  const draft = edited({ _tag: "RenameOutcome", name: passed, to: approved });
  if (draft === null) throw new Error("Expected a draft");
  const rebased = rebaseDraft(
    draft,
    newerOutcomes((outcomes) => ({
      ...outcomes,
      passed: { when: theirs, add: ["ready-to-merge"], remove: ["agent-review-findings"] },
    })),
  );
  expect(savedOutcomes(rebased)).toMatchObject({ approved: { when: theirs } });
  expect(savedOutcomes(rebased)).not.toHaveProperty("passed");
});

it("replaces the other member's description only with one that the draft changed", () => {
  const draft = edited(addToFindings, {
    _tag: "DescribeOutcome",
    name: OutcomeName.make("findings"),
    when: "Mine.",
  });
  if (draft === null) throw new Error("Expected a draft");
  const rebased = rebaseDraft(
    draft,
    newerOutcomes((outcomes) => ({
      ...outcomes,
      passed: { when: theirs, add: ["ready-to-merge"], remove: [] },
      findings: { when: theirs, add: ["agent-review-findings"], remove: [] },
    })),
  );
  expect(savedOutcomes(rebased)).toMatchObject({
    passed: { when: theirs },
    findings: { when: "Mine.", add: ["agent-review-findings", "needs-design"] },
  });
});

it("drops every edit of an outcome whose name the other member took first", () => {
  const escalate = OutcomeName.make("escalate");
  const draft = edited(
    { _tag: "AddOutcome", outcome: { name: escalate, when: "Mine." } },
    labelEdit(
      { kind: "moment", moment: { kind: "outcome", outcome: escalate }, key: "remove" },
      GitHubLabelName.make("agent-review-findings"),
      true,
    ),
    { _tag: "DescribeOutcome", name: escalate, when: "Mine again." },
    { _tag: "RenameOutcome", name: passed, to: approved },
    labelEdit(
      { kind: "moment", moment: { kind: "outcome", outcome: approved }, key: "add" },
      needsDesign,
      true,
    ),
    { _tag: "RemoveOutcome", name: approved },
    addToFindings,
  );
  if (draft === null) throw new Error("Expected a draft");
  const rebased = rebaseDraft(
    draft,
    newerOutcomes((outcomes) => ({
      ...outcomes,
      escalate: { when: theirs, add: ["ready-for-review"], remove: [] },
      approved: { when: theirs, add: [], remove: [] },
    })),
  );
  expect(savedOutcomes(rebased)).toMatchObject({
    passed: { when: "No finding blocks the merge." },
    findings: { add: ["agent-review-findings", "needs-design"] },
    escalate: { when: theirs, add: ["ready-for-review"], remove: [] },
    approved: { when: theirs, add: [], remove: [] },
  });
});

it.each([
  [
    "runs on a schedule",
    {
      ...dogfoodLoopValue(review),
      trigger: { on: "schedule", if: "true", cron: "0 * * * *", tz: "UTC" },
      labels: { _tag: "None" },
    },
    flowCopy.nowSchedule,
  ],
  ["doesn't decode", { ...dogfoodLoopValue(review), trigger: { on: "pr" } }, expect.any(String)],
] as const)("keeps the draft and its edits when the newer revision %s", (_, value, message) => {
  const draft = stale(edited(addToFindings));
  if (draft === undefined) throw new Error("Expected a draft");
  const rebased = rebaseDraft(draft, entity(value, 9));
  expect(rebased).toEqual({
    ...draft,
    failure: { _tag: "Failed", loop: review, message },
  });
});
