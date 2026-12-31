import { allowed } from "@usine/core/can";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { ConfigurationEntityView, StreamView } from "@usine/api/configuration";
import type { Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  editDraft,
  isUnsaved,
  reloadedDraft,
  renameInDrafts,
  supersededLoops,
  type DraftChange,
  type LoopDraft,
  type StoredLoop,
} from "./drafts";
import { labelEdit } from "./edits";
import {
  dogfoodLoopFiles,
  dogfoodLoopValue,
  flowLoopOf,
  flowStreams,
  triageErrorsValue,
} from "./fixture";

const review = "usine/review-pr";

const storedLoop = (value: Schema.JsonObject): StoredLoop => ({
  read: ConfigurationEntityView.make({
    key: entityKey("loop", review),
    value,
    text: dogfoodLoopFiles[review],
    number: ConfigurationRevisionNumber.make(7),
    can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
  }),
  loop: flowLoopOf(value),
});

const stored = storedLoop(dogfoodLoopValue(review));

/** `review-pr` with the condition and the repository that a loop on Sentry issues must have. */
const movableValue: Schema.JsonObject = {
  ...dogfoodLoopValue(review),
  trigger: {
    on: "github.pr",
    if: "true",
    label: ["ready-for-review"],
    without: ["review-passed", "ready-to-merge"],
  },
  repository: { _tag: "Some", value: "basaltbytes/usine" },
};
const movable = storedLoop(movableValue);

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

const editedOn = (
  streams: ReadonlyArray<StreamView>,
  from: StoredLoop,
  ...changes: ReadonlyArray<DraftChange>
) =>
  changes.reduce<LoopDraft | null>(
    (draft, change) => editDraft(draft ?? undefined, from, change, streams),
    null,
  );

const editedFrom = (from: StoredLoop, ...changes: ReadonlyArray<DraftChange>) =>
  editedOn(flowStreams, from, ...changes);

const edited = (...changes: ReadonlyArray<DraftChange>) => editedFrom(stored, ...changes);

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

// Catches a stream switched away and back that loses the trigger labels or the label changes, which
// makes the loop run on every pull request.
it("keeps what a stream refuses out of the save, and brings it back with the stream", () => {
  const none = { _tag: "None" };
  const away = [field("maxCycles", 5), field("trigger.on", "sentry.issue")];
  const back = field("trigger.on", "github.pr");
  const switched = editedFrom(movable, ...away);
  expect(switched?.value).toMatchObject({ labels: none, maxCycles: 5 });
  expect(switched?.value.trigger).toEqual({ on: "sentry.issue", if: "true" });
  expect(switched?.loop).toMatchObject({ label: [], without: [], labels: null });
  expect(editedFrom(movable, ...away, back)?.value).toEqual({ ...movableValue, maxCycles: 5 });
  // A label renamed in the meantime comes back with its new name.
  const rename = { from: label("ready-for-review"), to: label("review-me") };
  const renamed = editedFrom(
    movable,
    ...away,
    { _tag: "Labels", edit: { _tag: "RenameLabel", ...rename } },
    back,
  );
  expect(renamed?.value.trigger).toMatchObject({ label: ["review-me"] });
  const check = field("check", { _tag: "Some", value: "usine/review" });
  expect(edited(check, field("trigger.on", "github.issue"))?.value.check).toEqual(none);
});

// Catches fields that are lost when the loop is back on its stored stream, where nothing is left to
// save: the loop then runs on every issue, or without its check run.
it("brings back what a stream refuses after the form was its read again", () => {
  const plugin = storedLoop({ ...triageErrorsValue, name: review });
  const start = { kind: "trigger", key: "label" } as const;
  const toIssue = field("trigger.on", "github.issue");
  const changes = [
    toIssue,
    { _tag: "Labels", edit: labelEdit(start, needsDesign, true) } as const,
    field("trigger.on", "sentry.issue"),
  ];
  const returned = editedFrom(plugin, ...changes);
  if (returned === null) throw new Error("The draft lost the start label");
  expect(returned.value).toEqual(plugin.read.value);
  expect(isUnsaved(returned)).toBe(false);
  expect(editDraft(returned, plugin, toIssue, flowStreams)?.value.trigger).toEqual({
    on: "github.issue",
    if: "true",
    label: ["needs-design"],
  });
  const issue = storedLoop({ ...dogfoodLoopValue("usine/start-dev"), name: review });
  const toPr = field("trigger.on", "github.pr");
  const check = { _tag: "Some", value: "example/check" };
  expect(editedFrom(issue, toPr, field("check", check), toIssue, toPr)?.value.check).toEqual(check);
});

// Catches hidden fields that go with any save, since each one gives every loop a new revision number,
// and unsaved changes that go when another member changes the loop.
it("supersedes only a draft with nothing to save, once its loop has another value", () => {
  const ci = field("ci", { _tag: "Some", value: { fixLoop: review, timeoutSeconds: 1800 } });
  const hidden = edited(ci, field("ci", { _tag: "None" }));
  const unsaved = edited(addToFindings);
  if (hidden === null || unsaved === null) throw new Error("The loop has no draft");
  const name = stored.loop.name;
  const changed = storedLoop({ ...dogfoodLoopValue(review), maxCycles: 5 });
  const saved = {
    ...stored,
    read: ConfigurationEntityView.make({
      ...stored.read,
      number: ConfigurationRevisionNumber.make(8),
    }),
  };
  expect(supersededLoops(new Map([[name, hidden]]), [changed])).toEqual([name]);
  expect(supersededLoops(new Map([[name, hidden]]), [saved])).toEqual([]);
  expect(supersededLoops(new Map([[name, unsaved]]), [changed])).toEqual([]);
});

// Catches a CI policy that stays in the save on a stream of items that refuses it, and one that
// doesn't come back.
it("keeps the CI policy out of the save on a stream that doesn't list it", () => {
  const streams = flowStreams.map((stream) =>
    stream.name === "sentry.issue" ? StreamView.make({ ...stream, loopKeys: [] }) : stream,
  );
  const ci = { _tag: "Some", value: { fixLoop: review, timeoutSeconds: 1800 } };
  const away = [field("ci", ci), field("trigger.on", "sentry.issue")];
  expect(editedOn(streams, movable, ...away)?.value.ci).toEqual({ _tag: "None" });
  const back = editedOn(streams, movable, ...away, field("trigger.on", "github.pr"));
  expect(back?.value.ci).toEqual(ci);
});

// Catches an issue loop that can't be saved on pull requests, because its change on the pull request
// that passed CI has no row there to take it out.
it("leaves the pull request change of CI out on a stream of pull requests", () => {
  const issue = storedLoop({ ...dogfoodLoopValue("usine/start-dev"), name: review });
  const moved = editedFrom(issue, field("trigger.on", "github.pr"));
  expect(moved?.value.labels).toEqual({
    _tag: "Some",
    value: {
      onStart: { add: ["agent-in-progress"], remove: ["ready-for-agent"] },
      onGreen: { add: [], remove: ["agent-in-progress"] },
    },
  });
});

// Catches a CI policy without the `labels.onGreen` that the server requires with it, one that stays
// after the policy, and one on a stream that refuses `labels`.
it("declares what changes when CI passes exactly while the loop waits for CI", () => {
  const ci = field("ci", { _tag: "Some", value: { fixLoop: review, timeoutSeconds: 1800 } });
  const green = { value: { onGreen: { add: [], remove: [] } } };
  expect(edited(ci)?.value.labels).toMatchObject(green);
  const off = edited(ci, field("ci", { _tag: "None" }));
  expect(off?.value).toEqual(stored.read.value);
  expect(off === null || isUnsaved(off)).toBe(false);
  const plugin = editedFrom(movable, ci, field("trigger.on", "sentry.issue"));
  expect(plugin?.value).toMatchObject({ ci: { _tag: "Some" }, labels: { _tag: "None" } });
  // A label that CI passing adds goes into the new declaration.
  const slot = { kind: "moment", moment: { kind: "green" }, key: "add" } as const;
  const added = edited(ci, { _tag: "Labels", edit: labelEdit(slot, needsDesign, true) });
  expect(added?.value.labels).toMatchObject({ value: { onGreen: { add: ["needs-design"] } } });
});
