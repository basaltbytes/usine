import { useQueryClient } from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import type { ProjectId } from "@usine/core/project";
import type { ConfigurationEntityView, ConfigurationView } from "@usine/api/configuration";
import { useState } from "react";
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
} from "~/features/configuration/lib/flow/drafts";
import type { LabelFields } from "~/features/configuration/lib/flow/graph";
import {
  draftRename,
  editLabel,
  editLanes,
  revertLanes,
  type LabelDrafts,
  type LanesDraft,
} from "~/features/configuration/lib/flow/label/drafts";
import {
  flowSaves,
  labelAfterSave,
  lanesAfterSave,
  loopResult,
} from "~/features/configuration/lib/flow/label/store";
import type { FlowLane } from "~/features/configuration/lib/flow/lanes";
import type { DraftFailure, SaveResult } from "~/features/configuration/lib/flow/save";
import { entityQuery, useSaveEntities } from "~/features/configuration/queries";
import { flowCopy, type FlowCounts } from "~/features/configuration/strings";
import { useStreams } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";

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

/** Returns the drafts that Save has something to write for. */
const unsavedOf = (drafts: ReadonlyMap<LoopName, LoopDraft>): ReadonlyMap<LoopName, LoopDraft> =>
  new Map([...drafts].filter(([, draft]) => isUnsaved(draft)));

/** Returns the loop drafts after a save with `results`: a loop that wasn't saved keeps its draft. */
const loopsAfterSave = (
  drafts: ReadonlyMap<LoopName, LoopDraft>,
  results: ReadonlyArray<SaveResult>,
) =>
  [...drafts.values()].reduce((kept, draft) => {
    const result = loopResult(draft, results);
    if (result === undefined) return kept;
    const failure = failureOf(result);
    return withDraft(kept, draft.loop.name, failure === null ? null : { ...draft, failure });
  }, drafts);

/** Returns the label drafts after a save with `results`. */
const labelsAfterSave = (drafts: LabelDrafts, results: ReadonlyArray<SaveResult>): LabelDrafts =>
  new Map(
    [...drafts].flatMap(([key, draft]) => {
      const next = labelAfterSave(key, draft, results);
      return next === null ? [] : [[key, next] as const];
    }),
  );

/** Returns how many of each kind of draft there are. */
const countsOf = (
  loops: ReadonlyMap<LoopName, LoopDraft>,
  labels: LabelDrafts,
  lanes: LanesDraft | null,
): FlowCounts => ({ loops: loops.size, labels: labels.size, lanes: lanes === null ? 0 : 1 });

/**
 * Holds the drafts of the Loops page's Flow view until Save writes them or Discard drops them: one
 * whole form per changed loop, one per changed label, and the project's lanes. An entity whose
 * save failed keeps its draft with the reason. Save leaves out the loops that `configuration` no
 * longer has, and the loops whose draft holds only fields that their stream refuses. Such a draft
 * is dropped when the loop in `stored`, the loops as the page reads them now, has changed.
 */
export const useLoopDrafts = (
  project: ProjectId,
  configuration: ConfigurationView,
  stored: ReadonlyArray<StoredLoop>,
) => {
  const client = useQueryClient();
  const write = useSaveEntities();
  const [drafts, setDrafts] = useState<ReadonlyMap<LoopName, LoopDraft>>(new Map());
  const [labels, setLabels] = useState<LabelDrafts>(new Map());
  const [lanes, setLanes] = useState<LanesDraft | null>(null);
  const [created, setCreated] = useState(0);
  const [summary, setSummary] = useState<string | null>(null);
  const streams = useStreams();
  const superseded = supersededLoops(drafts, stored);
  // React renders again with the remaining drafts before it shows this render.
  if (superseded.length > 0)
    setDrafts(superseded.reduce((kept, loop) => withDraft(kept, loop, null), drafts));
  const { loops: loaded, quarantinedLoops } = configuration;
  const existing = new Set<string>([...loaded, ...quarantinedLoops].map(({ name }) => name));
  const unsaved = unsavedOf(drafts);
  const deleted = [...unsaved.keys()].filter((name) => !existing.has(name));
  const counts = countsOf(unsaved, labels, lanes);
  const edit = (stored: StoredLoop, change: DraftChange) => {
    setSummary(null);
    setDrafts((current) =>
      withDraft(
        current,
        stored.loop.name,
        editDraft(current.get(stored.loop.name), stored, change, streams),
      ),
    );
  };
  /** Sets the label named `from` (`null` for a new one) to `value`, or deletes it for `null`. */
  const editLabelDraft = (
    read: ReadonlyArray<LabelFields>,
    from: string | null,
    value: LabelFields | null,
  ) => {
    setSummary(null);
    setCreated(created + 1);
    setLabels((current) => editLabel(current, read, from, value, `new:${created}`));
  };
  const editLanesDraft = (read: ConfigurationEntityView, next: ReadonlyArray<FlowLane>) => {
    setSummary(null);
    setLanes((current) => editLanes(current, read, next));
  };
  const save = () => {
    const before = counts;
    const savable = [...unsaved.values()].filter(({ loop }) => existing.has(loop.name));
    write.mutate(flowSaves(project, labels, lanes, savable, streams), {
      onSuccess: (results) => {
        const loops = loopsAfterSave(drafts, results);
        const nextLabels = labelsAfterSave(labels, results);
        const nextLanes = lanesAfterSave(lanes, results);
        setDrafts(loops);
        setLabels(nextLabels);
        setLanes(nextLanes);
        const failed = countsOf(unsavedOf(loops), nextLabels, nextLanes);
        setSummary(
          flowCopy.saveSummary(
            {
              loops: before.loops - failed.loops,
              labels: before.labels - failed.labels,
              lanes: before.lanes - failed.lanes,
            },
            failed,
          ),
        );
      },
    });
  };
  /**
   * Reads the stored loop as it is now and drops the draft of `loop`, except the label renames of
   * the page, which the loop takes again.
   */
  const reload = (loop: LoopName) => {
    const renames = [...labels.values()].flatMap((draft) => {
      const rename = draftRename(draft);
      return rename === null ? [] : [rename];
    });
    void client.fetchQuery({ ...entityQuery(entityKey("loop", loop)), staleTime: 0 }).then(
      (read) => {
        setSummary(null);
        setDrafts((current) => withDraft(current, loop, reloadedDraft(read, renames, streams)));
      },
      // The conflict's own read of the loop shows the error, and the draft stays as it was.
      () => undefined,
    );
  };
  /**
   * Reads the configuration as it is now and drops the label draft `key`. A rename that no save
   * wrote is taken back in the loop drafts and the lanes draft too.
   */
  const reloadLabel = (key: string) => {
    const draft = labels.get(key);
    const rename = draft === undefined ? null : draftRename(draft);
    void client.fetchQuery({ ...configurationQuery(), staleTime: 0 }).then(
      () => {
        setSummary(null);
        setLabels((current) => {
          const kept = new Map(current);
          kept.delete(key);
          return kept;
        });
        if (rename === null || rename.saved) return;
        const back = { from: rename.to, to: rename.from };
        setDrafts((current) => renameInDrafts(current, back, streams));
        setLanes((current) => revertLanes(current, rename));
      },
      () => undefined,
    );
  };
  /** Reads the project as it is now and drops the lanes draft. */
  const reloadLanes = () => {
    if (lanes === null) return;
    void client.fetchQuery({ ...entityQuery(lanes.read.key), staleTime: 0 }).then(
      () => {
        setSummary(null);
        setLanes(null);
      },
      () => undefined,
    );
  };
  return {
    /** The loop drafts that Save writes. */
    drafts: unsaved,
    /** Every loop draft, also one that holds only fields that its stream refuses. */
    entered: drafts,
    labels,
    lanes,
    /** The loops with a draft that the configuration no longer has. */
    deleted,
    counts,
    canSave: !write.isPending && counts.loops + counts.labels + counts.lanes > deleted.length,
    summary,
    saving: write.isPending,
    error: write.error,
    edit,
    editLabel: editLabelDraft,
    editLanes: editLanesDraft,
    save,
    reload,
    reloadLabel,
    reloadLanes,
    discardLoop: (loop: LoopName) => {
      setSummary(null);
      setDrafts((current) => withDraft(current, loop, null));
    },
    discard: () => {
      setDrafts(new Map());
      setLabels(new Map());
      setLanes(null);
      setSummary(null);
    },
  };
};
