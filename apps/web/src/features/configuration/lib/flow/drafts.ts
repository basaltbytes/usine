import type { GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { StreamView } from "@usine/orchestrator/operator";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Result, type Schema } from "effect";
import { withField } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import { applyEdit, type LoopEdit } from "./edits";
import { readFlowLoop, writeFlowLoop, type FlowLoop } from "./model";
import { sameJson, type DraftFailure } from "./save";

/** A loop as the page read it from the configuration store. */
export type StoredLoop = { readonly read: ConfigurationEntityView; readonly loop: FlowLoop };

/**
 * The edited form of a loop: its whole form JSON, the read that the edits began from, the loop's
 * labels as the Flow view reads them, and the reason the last save left the draft.
 */
export type LoopDraft = StoredLoop & {
  readonly value: Schema.JsonObject;
  readonly failure: DraftFailure | null;
};

/** One change of a draft: a label edit, or a new value for the field at `path` of the form JSON. */
export type DraftChange =
  | { readonly _tag: "Labels"; readonly edit: LoopEdit }
  | { readonly _tag: "Field"; readonly path: string; readonly value: Schema.Json | undefined };

/** A draft's form JSON, and the loop that the Flow view reads from it. */
type DraftForm = { readonly value: Schema.JsonObject; readonly loop: FlowLoop };

/**
 * Returns `value` after `change`, and the loop that the Flow view reads from it. A value that no
 * longer reads as an issue or pull request loop, such as one with a blank prompt, keeps the last
 * loop that it read as, so that the canvas and the label editors stay.
 */
const applyChange = (
  { value, loop }: DraftForm,
  change: DraftChange,
  streams: ReadonlyArray<StreamView>,
): DraftForm => {
  if (change._tag === "Labels") {
    const next = applyEdit(loop, change.edit);
    return { value: writeFlowLoop(value, next), loop: next };
  }
  const next = withField(value, change.path, change.value);
  const read = readFlowLoop(next, streams);
  return {
    value: next,
    loop: Result.isSuccess(read) && read.success !== null ? read.success : loop,
  };
};

/**
 * Returns the draft of `stored` after `change`, or `null` when the loop no longer differs from its
 * read. A draft that a save found stale stays, with its failure, until it is reloaded. `streams`
 * tells which stream a changed `trigger.on` names.
 */
export const editDraft = (
  draft: LoopDraft | undefined,
  stored: StoredLoop,
  change: DraftChange,
  streams: ReadonlyArray<StreamView>,
): LoopDraft | null => {
  const current = draft ?? {
    ...stored,
    value: objectValue(stored.read.value),
    failure: null,
  };
  const stale = current.failure?._tag === "Stale" ? current.failure : null;
  const next = { ...current, ...applyChange(current, change, streams), failure: stale };
  return stale === null && sameJson(next.value, current.read.value) ? null : next;
};

/** A label name that changes to another in the loops that use it. */
type Rename = { readonly from: GitHubLabelName; readonly to: GitHubLabelName };

const renameChange = ({ from, to }: Rename): DraftChange => ({
  _tag: "Labels",
  edit: { _tag: "RenameLabel", from, to },
});

/**
 * Returns the draft of the loop that `read` holds with each of `renames` applied and no other
 * change, or `null` when the loop uses none of the renamed labels or isn't a loop that the Flow
 * view edits. Reload loop uses it, so that a reloaded loop keeps the label renames of the page.
 */
export const reloadedDraft = (
  read: ConfigurationEntityView,
  renames: ReadonlyArray<Rename>,
  streams: ReadonlyArray<StreamView>,
): LoopDraft | null => {
  const loop = readFlowLoop(read.value, streams);
  if (Result.isFailure(loop) || loop.success === null) return null;
  const stored = { read, loop: loop.success };
  return renames.reduce<LoopDraft | null>(
    (draft, rename) => editDraft(draft ?? undefined, stored, renameChange(rename), streams),
    null,
  );
};

/**
 * Returns `drafts` with label `from` named `to` in every draft. A draft that is then its read is
 * dropped.
 */
export const renameInDrafts = (
  drafts: ReadonlyMap<LoopName, LoopDraft>,
  rename: Rename,
  streams: ReadonlyArray<StreamView>,
): ReadonlyMap<LoopName, LoopDraft> =>
  new Map(
    [...drafts].flatMap(([name, draft]) => {
      const next = editDraft(draft, draft, renameChange(rename), streams);
      return next === null ? [] : [[name, next] as const];
    }),
  );
