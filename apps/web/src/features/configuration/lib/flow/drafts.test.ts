import { allowed } from "@usine/core/can";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { ConfigurationEntityView } from "@usine/api/configuration";
import type { Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  editDraft,
  reloadedDraft,
  renameInDrafts,
  type DraftChange,
  type LoopDraft,
  type StoredLoop,
} from "./drafts";
import { labelEdit } from "./edits";
import { dogfoodFlowLoop, dogfoodLoopFiles, dogfoodLoopValue, flowStreams } from "./fixture";

const review = "usine/review-pr";

const stored: StoredLoop = {
  read: ConfigurationEntityView.make({
    key: entityKey("loop", review),
    value: dogfoodLoopValue(review),
    text: dogfoodLoopFiles[review],
    number: ConfigurationRevisionNumber.make(7),
    can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
  }),
  loop: dogfoodFlowLoop(review),
};

const findings = {
  kind: "moment",
  moment: { kind: "outcome", outcome: OutcomeName.make("findings") },
  key: "add",
} as const;
const label = GitHubLabelName.make;
const needsDesign = label("needs-design");
const addToFindings: DraftChange = {
  _tag: "Labels",
  edit: labelEdit(findings, needsDesign, true),
};
const removeFromFindings: DraftChange = {
  _tag: "Labels",
  edit: labelEdit(findings, needsDesign, false),
};
const field = (path: string, value: Schema.Json | undefined): DraftChange => ({
  _tag: "Field",
  path,
  value,
});

const edited = (...changes: ReadonlyArray<DraftChange>) =>
  changes.reduce<LoopDraft | null>(
    (draft, change) => editDraft(draft ?? undefined, stored, change, flowStreams),
    null,
  );

const stale = (draft: LoopDraft | null): LoopDraft | undefined =>
  draft === null
    ? undefined
    : { ...draft, failure: { _tag: "Stale", id: "loop", key: entityKey("loop", review) } };

it("drops a draft whose changes undo every change", () => {
  expect(edited(addToFindings)).not.toBeNull();
  expect(edited(addToFindings, removeFromFindings)).toBeNull();
  expect(edited(field("maxCycles", 5), field("maxCycles", 3))).toBeNull();
});

it("writes a label edit into the whole form and keeps the loop's other fields", () => {
  const draft = edited(field("agent", "developer"), addToFindings);
  expect(draft?.value).toMatchObject({
    agent: "developer",
    step: "run",
    labels: {
      _tag: "Some",
      value: { outcomes: { findings: { add: ["agent-review-findings", "needs-design"] } } },
    },
  });
  expect(draft?.loop.labels?.outcomes.find(({ name }) => name === "findings")?.add).toContain(
    needsDesign,
  );
});

it("sets a field of the form, and the Flow view's loop follows it", () => {
  const draft = edited(field("trigger.on", "github.issue"), field("body", "Review it again."));
  expect(draft?.value).toMatchObject({ trigger: { on: "github.issue" }, body: "Review it again." });
  expect(draft?.loop).toMatchObject({ stream: "github.issue", kind: "issue" });
});

it("keeps the last loop that the form read as while the form doesn't read as one", () => {
  const draft = edited(field("body", ""));
  expect(draft?.value.body).toBe("");
  expect(draft?.loop).toEqual(stored.loop);
  // A label edit still applies, and doesn't bring the prompt back.
  const labeled = editDraft(draft ?? undefined, stored, addToFindings, flowStreams);
  expect(labeled?.value.body).toBe("");
  expect(labeled?.value).toMatchObject({
    labels: {
      value: { outcomes: { findings: { add: ["agent-review-findings", "needs-design"] } } },
    },
  });
});

it("removes a field set to undefined, such as a blank condition", () => {
  const draft = edited(field("trigger.if", "!item.isDraft"));
  expect(draft?.value.trigger).toHaveProperty("if", "!item.isDraft");
  expect(
    editDraft(draft ?? undefined, stored, field("trigger.if", undefined), flowStreams),
  ).toBeNull();
});

it("keeps a stale draft and its failure after changes, even one that undoes every change", () => {
  const draft = stale(edited(addToFindings));
  const undone = editDraft(draft, stored, removeFromFindings, flowStreams);
  expect(undone?.failure).toEqual({ _tag: "Stale", id: "loop", key: entityKey("loop", review) });
  expect(editDraft(undone ?? undefined, stored, addToFindings, flowStreams)?.failure).toEqual({
    _tag: "Stale",
    id: "loop",
    key: entityKey("loop", review),
  });
});

it("clears a refusal other than stale on the next change", () => {
  const draft = edited(addToFindings);
  const refused =
    draft === null
      ? undefined
      : {
          ...draft,
          failure: {
            _tag: "Invalid",
            id: "loop",
            key: entityKey("loop", review),
            message: "Invalid",
            problems: [],
          } as const,
        };
  expect(editDraft(refused, stored, field("maxCycles", 4), flowStreams)?.failure).toBeNull();
  expect(editDraft(refused, stored, removeFromFindings, flowStreams)).toBeNull();
});

it("gives a reloaded loop the label renames of the page, and no other change", () => {
  const rename = { from: label("ready-for-review"), to: label("review-me") };
  const unused = { from: label("not-used"), to: label("still-not-used") };
  const draft = reloadedDraft(stored.read, [unused, rename], flowStreams);
  expect(draft?.value).toMatchObject({ trigger: { label: ["review-me"] } });
  expect(draft?.read).toBe(stored.read);
  expect(reloadedDraft(stored.read, [unused], flowStreams)).toBeNull();
  expect(reloadedDraft(stored.read, [], flowStreams)).toBeNull();
});

it("renames a label in every loop draft, and drops a draft that is then its read", () => {
  const rename = { from: label("ready-for-review"), to: label("review-me") };
  const back = { from: rename.to, to: rename.from };
  const renamed = reloadedDraft(stored.read, [rename], flowStreams);
  const both = edited(addToFindings, { _tag: "Labels", edit: { _tag: "RenameLabel", ...rename } });
  if (renamed === null || both === null) throw new Error("The loop doesn't use the label");
  expect(renameInDrafts(new Map([[stored.loop.name, renamed]]), back, flowStreams).size).toBe(0);
  // A draft with another change keeps it.
  const kept = renameInDrafts(new Map([[stored.loop.name, both]]), back, flowStreams).get(
    stored.loop.name,
  );
  expect(kept?.value).toEqual(edited(addToFindings)?.value);
});
