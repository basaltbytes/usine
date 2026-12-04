import { useQueryClient } from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { useState } from "react";
import { entityKey } from "~/features/configuration/lib/entities";
import { writeFlowLoop, type FlowLoop } from "~/features/configuration/lib/flow/model";
import {
  sameJson,
  type DraftFailure,
  type SaveResult,
} from "~/features/configuration/lib/flow/save";
import { entityQuery, useSaveLoops } from "~/features/configuration/queries";
import { flowCopy } from "~/features/configuration/strings";
import { objectValue } from "~/lib/configuration/json";

/** A loop as the page read it from the configuration store. */
export type StoredLoop = { readonly read: ConfigurationEntityView; readonly loop: FlowLoop };

/** The edited labels of a loop, on the read that the edit began from. */
export type LoopDraft = StoredLoop & { readonly failure: DraftFailure | null };

const written = ({ read, loop }: StoredLoop) => writeFlowLoop(objectValue(read.value), loop);

const unchanged = (draft: StoredLoop) => sameJson(written(draft), draft.read.value);

const failureOf = (result: SaveResult): DraftFailure | null =>
  result._tag === "Saved" ? null : result;

/**
 * Holds the Flow view's draft edits, one per changed loop, until Save writes them or Discard drops
 * them. A loop whose save failed keeps its draft with the reason.
 */
export const useLoopDrafts = () => {
  const client = useQueryClient();
  const write = useSaveLoops();
  const [drafts, setDrafts] = useState<ReadonlyMap<LoopName, LoopDraft>>(new Map());
  const [summary, setSummary] = useState<string | null>(null);
  const edit = (stored: StoredLoop, change: (loop: FlowLoop) => FlowLoop) => {
    setSummary(null);
    setDrafts((current) => {
      const draft = current.get(stored.loop.name) ?? { ...stored, failure: null };
      const next = { ...draft, loop: change(draft.loop) };
      const kept = new Map(current);
      // A stale read stays a draft until it is reloaded, even when the edit undoes every change.
      if (unchanged(next) && draft.failure?._tag !== "Stale") kept.delete(stored.loop.name);
      else
        kept.set(stored.loop.name, {
          ...next,
          failure: draft.failure?._tag === "Stale" ? draft.failure : null,
        });
      return kept;
    });
  };
  const save = () => {
    const changed = [...drafts.values()];
    write.mutate(
      changed.map((draft) => ({ loop: draft.loop.name, base: draft.read, value: written(draft) })),
      {
        onSuccess: (results) => {
          setDrafts((current) => {
            const kept = new Map(current);
            for (const result of results) {
              const draft = kept.get(result.loop);
              const failure = failureOf(result);
              if (draft === undefined) continue;
              if (failure === null) kept.delete(result.loop);
              else kept.set(result.loop, { ...draft, failure });
            }
            return kept;
          });
          const saved = results.filter(({ _tag }) => _tag === "Saved").length;
          setSummary(flowCopy.saveSummary(saved, results.length - saved));
        },
      },
    );
  };
  /** Moves the draft of `loop` onto the stored loop as it is now, keeping its label edits. */
  const reload = (loop: LoopName) =>
    void client.fetchQuery({ ...entityQuery(entityKey("loop", loop)), staleTime: 0 }).then(
      (entity) =>
        setDrafts((current) => {
          const draft = current.get(loop);
          if (draft === undefined) return current;
          return new Map(current).set(loop, { ...draft, read: entity, failure: null });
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
