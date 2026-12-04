import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Result } from "effect";
import { flowCopy } from "~/features/configuration/strings";
import { objectValue } from "~/lib/configuration/json";
import { applyEdit, applyEdits, type LoopEdit } from "./edits";
import { readFlowLoop, writeFlowLoop, type FlowLoop } from "./model";
import { sameJson, type DraftFailure } from "./save";

/** A loop as the page read it from the configuration store. */
export type StoredLoop = { readonly read: ConfigurationEntityView; readonly loop: FlowLoop };

/**
 * The edited labels of a loop: the read that the edits began from, the edits in order, and the
 * loop after them.
 */
export type LoopDraft = StoredLoop & {
  readonly edits: ReadonlyArray<LoopEdit>;
  readonly failure: DraftFailure | null;
};

/** Returns the stored form JSON that saving `draft` writes. */
export const draftValue = ({ read, loop }: StoredLoop) =>
  writeFlowLoop(objectValue(read.value), loop);

const unchanged = (draft: StoredLoop) => sameJson(draftValue(draft), draft.read.value);

/**
 * Returns the draft of `stored` after `edit`, or `null` when the loop no longer differs from its
 * read. A draft that a save found stale stays, with its failure, until it is reloaded.
 */
export const editDraft = (
  draft: LoopDraft | undefined,
  stored: StoredLoop,
  edit: LoopEdit,
): LoopDraft | null => {
  const current = draft ?? { ...stored, edits: [], failure: null };
  const stale = current.failure?._tag === "Stale" ? current.failure : null;
  const next = {
    ...current,
    loop: applyEdit(current.loop, edit),
    edits: [...current.edits, edit],
    failure: stale,
  };
  return stale === null && unchanged(next) ? null : next;
};

/**
 * Applies the edits of `draft` to `read`, a newer revision of its loop. Returns `null` when the
 * edits change nothing in it, and a draft with the decoding message when `read` is no longer an
 * issue or pull request loop.
 */
export const rebaseDraft = (draft: LoopDraft, read: ConfigurationEntityView): LoopDraft | null => {
  const loop = readFlowLoop(read.value);
  if (Result.isFailure(loop) || loop.success === null)
    return {
      ...draft,
      failure: {
        _tag: "Failed",
        loop: draft.loop.name,
        message: Result.isFailure(loop) ? loop.failure : flowCopy.nowSchedule,
      },
    };
  const next = {
    read,
    loop: applyEdits(loop.success, draft.edits),
    edits: draft.edits,
    failure: null,
  };
  return unchanged(next) ? null : next;
};
