import { DeclaredLabel, GitHubLabelColor } from "@usine/config/label";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Option, Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";
import { sameLabel, type LabelFields } from "~/features/configuration/lib/flow/graph";
import { lanesJson, renameLaneLabel, type FlowLane } from "~/features/configuration/lib/flow/lanes";
import { sameJson, type DraftFailure } from "~/features/configuration/lib/flow/save";

/**
 * The edit of one declared label: the label as the page read it, `null` for a new one, and as
 * edited, `null` once deleted. A rename changes the name of `value`. `store.ts` turns drafts
 * into writes.
 */
export type LabelDraft = {
  readonly base: LabelFields | null;
  readonly value: LabelFields | null;
  /**
   * The new name of a renamed label that a save created while the old label, `base`, is still to
   * delete; `null` otherwise. `value` is then `null`.
   */
  readonly created: GitHubLabelName | null;
  readonly failure: DraftFailure | null;
};

/** A rename that a label draft holds. */
export type LabelRename = {
  readonly from: GitHubLabelName;
  readonly to: GitHubLabelName;
  /** Whether a save created the label named `to`, so that only the old label is left to delete. */
  readonly saved: boolean;
};

/** Returns the rename that `draft` holds, or `null` when it holds none. */
export const draftRename = ({ base, value, created }: LabelDraft): LabelRename | null => {
  if (base === null) return null;
  if (value === null)
    return created === null ? null : { from: base.name, to: created, saved: true };
  return base.name === value.name ? null : { from: base.name, to: value.name, saved: false };
};

/** Label drafts by a key that stays the same while the draft is edited. */
export type LabelDrafts = ReadonlyMap<string, LabelDraft>;

/** The edit of the project's lanes: the project as the page read it, and the lanes as edited. */
export type LanesDraft = {
  readonly read: ConfigurationEntityView;
  readonly lanes: ReadonlyArray<FlowLane>;
  readonly failure: DraftFailure | null;
};

const sameFields = (left: LabelFields | null, right: LabelFields | null) =>
  left === null || right === null
    ? left === right
    : left.name === right.name &&
      left.color === right.color &&
      left.description === right.description;

/** The color of a new label until the member picks one: GitHub's blue. */
export const defaultLabelColor = "1d76db";

/** Why the label form can't take a name: blank, longer than GitHub allows, or another label's. */
export type NameProblem = "blank" | "long" | "taken";

/**
 * Returns the problem with `name` for the label named `from` (`null` for a new one) among the
 * labels named `others`. usine compares label names without case.
 */
export const nameProblem = (
  others: ReadonlyArray<string>,
  from: string | null,
  name: string,
): NameProblem | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "blank";
  if (!Schema.is(GitHubLabelName)(trimmed)) return "long";
  return others.some(
    (other) => (from === null || !sameLabel(other, from)) && sameLabel(other, trimmed),
  )
    ? "taken"
    : null;
};

/** Whether `color` isn't six hex digits, as GitHub stores a label color. */
export const colorProblem = (color: string): boolean => !Schema.is(GitHubLabelColor)(color);

/** Whether `description` is longer than a declared label's description can be. */
export const descriptionProblem = (description: string): boolean =>
  Option.isNone(Schema.decodeOption(DeclaredLabel)({ name: "label", description }));

/**
 * Returns the declared labels after `drafts`: those that the page read, as edited and without the
 * deleted ones, then the new ones.
 */
export const declaredAfter = (
  read: ReadonlyArray<LabelFields>,
  drafts: LabelDrafts,
): ReadonlyArray<LabelFields> => {
  const edited = [...drafts.values()];
  const kept = read.flatMap((label) => {
    const draft = edited.find(({ base }) => base !== null && sameLabel(base.name, label.name));
    if (draft === undefined) return [label];
    return draft.value === null ? [] : [draft.value];
  });
  const added = edited.flatMap(({ base, value }) =>
    value !== null &&
    !kept.some(({ name }) => sameLabel(name, value.name)) &&
    (base === null || !read.some(({ name }) => sameLabel(name, base.name)))
      ? [value]
      : [],
  );
  return [...kept, ...added];
};

/**
 * Returns `drafts` with the label named `from` set to `value`, or deleted for `null`. `from` is the
 * label's name as the view shows it, or `null` for a new label. A label that loops use without a
 * declaration, or a new one, gets a draft under `key`; one that a draft deleted takes that draft
 * again, so that no two drafts write the same label. A draft that is back to its read is dropped,
 * unless a save found it stale.
 */
export const editLabel = (
  drafts: LabelDrafts,
  read: ReadonlyArray<LabelFields>,
  from: string | null,
  value: LabelFields | null,
  key: string,
): LabelDrafts => {
  const entries = [...drafts];
  const found =
    from === null
      ? undefined
      : entries.find(([, draft]) => draft.value !== null && sameLabel(draft.value.name, from));
  const deleted = (name: string | null | undefined) =>
    name === null || name === undefined
      ? undefined
      : entries.find(
          ([, { base, value: edited }]) =>
            base !== null && edited === null && sameLabel(base.name, name),
        );
  const stored = from === null ? undefined : read.find(({ name }) => sameLabel(name, from));
  // Another draft renamed the stored label, so this one declares a new label with its name.
  const taken =
    stored !== undefined &&
    entries.some(([, { base }]) => base !== null && sameLabel(base.name, stored.name));
  const [draftKey, current] =
    found ??
    deleted(from) ??
    deleted(value?.name) ??
    (stored === undefined || taken
      ? [key, undefined]
      : [canonicalLabelName(stored.name), undefined]);
  const base = current === undefined ? (taken ? null : (stored ?? null)) : current.base;
  const stale = current?.failure?._tag === "Stale" ? current.failure : null;
  const next = new Map(drafts);
  if (stale === null && sameFields(base, value)) next.delete(draftKey);
  else next.set(draftKey, { base, value, created: null, failure: stale });
  return next;
};

/**
 * Returns the lanes draft of the project `read` with `lanes`, or `null` when they are the lanes it
 * read. A draft that a save found stale keeps its read and its failure until it is reloaded.
 */
export const editLanes = (
  draft: LanesDraft | null,
  read: ConfigurationEntityView,
  lanes: ReadonlyArray<FlowLane>,
): LanesDraft | null => {
  const base = draft?.read ?? read;
  const stale = draft?.failure?._tag === "Stale" ? draft.failure : null;
  return stale === null && sameJson(lanesJson(lanes), objectValue(base.value).lanes ?? [])
    ? null
    : { read: base, lanes, failure: stale };
};

/**
 * Returns the lanes draft with label `to` named `from` again, or `null` when the lanes are then the
 * ones it read. Reload label uses it to take a rename back.
 */
export const revertLanes = (
  draft: LanesDraft | null,
  { from, to }: Pick<LabelRename, "from" | "to">,
): LanesDraft | null =>
  draft === null ? null : editLanes(draft, draft.read, renameLaneLabel(draft.lanes, to, from));
