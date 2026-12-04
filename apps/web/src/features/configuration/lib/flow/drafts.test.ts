import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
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
const addToFindings = labelEdit(findings, needsDesign, true);
const removeFromFindings = labelEdit(findings, needsDesign, false);

const edited = (...edits: ReadonlyArray<LoopEdit>) =>
  edits.reduce<LoopDraft | null>(
    (draft, edit) => editDraft(draft ?? undefined, stored, edit),
    null,
  );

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
    {
      _tag: "EditOutcome",
      name: OutcomeName.make("passed"),
      outcome: { name: OutcomeName.make("approved"), when: "No finding blocks the merge." },
    },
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
