import { useQueryClient } from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import { useState } from "react";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  draftValue,
  editDraft,
  rebaseDraft,
  type LoopDraft,
  type StoredLoop,
} from "~/features/configuration/lib/flow/drafts";
import type { LoopEdit } from "~/features/configuration/lib/flow/edits";
import type { DraftFailure, SaveResult } from "~/features/configuration/lib/flow/save";
import { entityQuery, useSaveLoops } from "~/features/configuration/queries";
import { flowCopy } from "~/features/configuration/strings";

const failureOf = (result: SaveResult): DraftFailure | null =>
  result._tag === "Saved" ? null : result;

/** Returns `drafts` with the draft of `loop` set to `draft`, or without it for `null`. */
const withDraft = (
  drafts: ReadonlyMap<LoopName, LoopDraft>,
  loop: LoopName,
  draft: LoopDraft | null,
): ReadonlyMap<LoopName, LoopDraft> => {
  const kept = new Map(drafts);
  if (draft === null) kept.delete(loop);
  else kept.set(loop, draft);
  return kept;
};

/**
 * Holds the Flow view's draft edits, one per changed loop, until Save writes them or Discard drops
 * them. A loop whose save failed keeps its draft with the reason.
 */
export const useLoopDrafts = () => {
  const client = useQueryClient();
  const write = useSaveLoops();
  const [drafts, setDrafts] = useState<ReadonlyMap<LoopName, LoopDraft>>(new Map());
  const [summary, setSummary] = useState<string | null>(null);
  const edit = (stored: StoredLoop, change: LoopEdit) => {
    setSummary(null);
    setDrafts((current) =>
      withDraft(
        current,
        stored.loop.name,
        editDraft(current.get(stored.loop.name), stored, change),
      ),
    );
  };
  const save = () => {
    const changed = [...drafts.values()];
    write.mutate(
      changed.map((draft) => ({
        loop: draft.loop.name,
        base: draft.read,
        value: draftValue(draft),
      })),
      {
        onSuccess: (results) => {
          setDrafts((current) =>
            results.reduce((kept, result) => {
              const draft = kept.get(result.loop);
              if (draft === undefined) return kept;
              const failure = failureOf(result);
              return withDraft(kept, result.loop, failure === null ? null : { ...draft, failure });
            }, current),
          );
          const saved = results.filter(({ _tag }) => _tag === "Saved").length;
          setSummary(flowCopy.saveSummary(saved, results.length - saved));
        },
      },
    );
  };
  /** Applies the edits of the draft of `loop` to the stored loop as it is now. */
  const reload = (loop: LoopName) =>
    void client.fetchQuery({ ...entityQuery(entityKey("loop", loop)), staleTime: 0 }).then(
      (entity) =>
        setDrafts((current) => {
          const draft = current.get(loop);
          return draft === undefined
            ? current
            : withDraft(current, loop, rebaseDraft(draft, entity));
        }),
      // The conflict's own read of the loop shows the error, and the draft stays as it was.
      () => undefined,
    );
  return {
    drafts,
    summary,
    saving: write.isPending,
    error: write.error,
    edit,
    save,
    reload,
    discard: () => {
      setDrafts(new Map());
      setSummary(null);
    },
  };
};
