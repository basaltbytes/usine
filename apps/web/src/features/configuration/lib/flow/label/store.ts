import type { Project } from "@usine/config/project";
import type { ProjectId } from "@usine/core/project";
import type { StreamView } from "@usine/orchestrator/operator";
import { Option, Result, type Schema } from "effect";
import { entityKey } from "~/features/configuration/lib/entities";
import { objectValue } from "~/lib/configuration/json";
import type { LoopDraft } from "~/features/configuration/lib/flow/drafts";
import {
  labelFields,
  labelUsage,
  sameLabel,
  usageLoops,
  type LabelFields,
} from "~/features/configuration/lib/flow/graph";
import { draftRename, type LabelDraft, type LabelDrafts, type LanesDraft } from "./drafts";
import { laneOf, lanesJson, readLanes } from "~/features/configuration/lib/flow/lanes";
import { readFlowLoop } from "~/features/configuration/lib/flow/model";
import type { DraftFailure, EntitySave, SaveResult } from "~/features/configuration/lib/flow/save";

// The storage of the Flow view's label declarations and lanes: what the view reads, what Save
// writes, and what a save's results leave of the drafts. A label declaration is a `label` entity
// of the project, named `project/label`; the lanes are the `lanes` of the project entity. A
// maintainer of the project changes both.

/** Returns the label declarations that the Flow view shows: those of `project`. */
export const readDeclarations = (project: Project): ReadonlyArray<LabelFields> =>
  project.labels.map(labelFields);

/** Returns the key of the `label` entity of the label `name` that `project` declares. */
const labelKey = (project: ProjectId, name: string) => entityKey("label", `${project}/${name}`);

/** Returns the form JSON of a label entity, which leaves out a color or description it hasn't. */
const labelJson = ({ name, color, description }: LabelFields): Schema.JsonObject => {
  const entries: Array<readonly [string, string]> = [["name", name]];
  if (color !== null) entries.push(["color", color]);
  if (description !== null) entries.push(["description", description]);
  return Object.fromEntries(entries);
};

const lanesId = "lanes";
const loopId = (draft: LoopDraft) => `loop:${draft.loop.name}`;
const createId = (key: string) => `label:${key}:create`;
const removeId = (key: string) => `label:${key}:remove`;

/** Whether `save` waits for another save. */
const waits = (save: EntitySave) => (save.after ?? []).length > 0;

/** The writes of one label draft. The store has no rename: a new name is a create and a delete. */
type LabelWrites = {
  readonly create: EntitySave | null;
  readonly remove: EntitySave | null;
  /** Whether the new name differs from the old one only in case, which is one label to the store. */
  readonly caseOnly: boolean;
};

/**
 * Returns the writes of the label draft under `key` in `project`. The delete of a renamed label waits for the
 * create of the new one and for each of `carriers`, the saves that take the old name out of a loop
 * or the lanes. A new name that differs only in case is deleted first, then created.
 */
const labelWrites = (
  project: ProjectId,
  key: string,
  draft: LabelDraft,
  carriers: ReadonlyArray<string>,
): LabelWrites => {
  const { base, value } = draft;
  const renamed = base !== null && value !== null && base.name !== value.name;
  const caseOnly = renamed && sameLabel(base.name, value.name);
  const remove: EntitySave | null =
    base === null || (value !== null && !renamed)
      ? null
      : {
          id: removeId(key),
          key: labelKey(project, base.name),
          base: { value: labelJson(base), number: null },
          value: null,
          after:
            caseOnly || draftRename(draft) === null
              ? []
              : [...(value === null ? [] : [createId(key)]), ...carriers],
        };
  const create: EntitySave | null =
    value === null
      ? null
      : {
          id: createId(key),
          key: labelKey(project, value.name),
          base: { value: base === null || renamed ? null : labelJson(base), number: null },
          value: labelJson(value),
          after: caseOnly ? [removeId(key)] : [],
        };
  return { create, remove, caseOnly };
};

/** Returns the ids of the saves of `lanes` and `loops` whose read uses label `name`. */
const carriersOf = (
  name: string,
  lanes: LanesDraft | null,
  loops: ReadonlyArray<LoopDraft>,
  streams: ReadonlyArray<StreamView>,
): ReadonlyArray<string> => [
  ...(lanes !== null &&
  Option.match(readLanes(lanes.read.value), {
    onNone: () => false,
    onSome: (read) => laneOf(read, name) !== null,
  })
    ? [lanesId]
    : []),
  ...loops.flatMap((draft) => {
    const read = readFlowLoop(draft.read.value, streams);
    return Result.isSuccess(read) &&
      read.success !== null &&
      usageLoops(labelUsage(name, [read.success])).length > 0
      ? [loopId(draft)]
      : [];
  }),
];

/**
 * Returns `writes` in the order that sends each delete before the create of a label with the same
 * name in another draft. Two drafts that take each other's name have no such order and stay as
 * they are: the store refuses their creates.
 */
const ordered = (
  writes: ReadonlyArray<LabelWrites>,
  deleted: ReadonlyArray<string> = [],
): ReadonlyArray<EntitySave> => {
  if (writes.length === 0) return [];
  const blocked = ({ create }: LabelWrites) =>
    (create?.after ?? []).some((id) => !deleted.includes(id));
  const ready = writes.filter((entry) => !blocked(entry));
  const now = ready.length === 0 ? writes : ready;
  return [
    ...now.flatMap(({ create, remove }) => [
      ...(create === null ? [] : [create]),
      ...(remove === null ? [] : [remove]),
    ]),
    ...ordered(
      writes.filter((entry) => !now.includes(entry)),
      [...deleted, ...now.flatMap(({ remove }) => (remove === null ? [] : [remove.id]))],
    ),
  ];
};

/**
 * Returns the saves of the Flow view's drafts of `project`, in the order Save sends them: the labels
 * it creates or changes, the project's lanes, the loops, then the labels it deletes. Lanes and loops that use
 * a new label name then reference a declared label. The delete of a renamed label isn't sent
 * unless the new label, and every loop and the lanes that used the old name, were saved. A label
 * whose name another draft deletes is created after that delete. `streams` tells which loops are
 * on a stream of items.
 */
export const flowSaves = (
  project: ProjectId,
  labels: LabelDrafts,
  lanes: LanesDraft | null,
  loops: ReadonlyArray<LoopDraft>,
  streams: ReadonlyArray<StreamView>,
): ReadonlyArray<EntitySave> => {
  const writes = [...labels].map(([key, draft]) => {
    const rename = draftRename(draft);
    return labelWrites(
      project,
      key,
      draft,
      rename === null ? [] : carriersOf(rename.from, lanes, loops, streams),
    );
  });
  // A create of a name that another draft deletes waits for that delete.
  const late = writes.map((entry): LabelWrites => {
    const { create, caseOnly } = entry;
    if (create === null || caseOnly) return entry;
    const [earlier] = writes.flatMap((other) =>
      other !== entry &&
      other.remove !== null &&
      sameLabel(other.remove.key.identifier, create.key.identifier)
        ? [other.remove]
        : [],
    );
    return earlier === undefined ? entry : { ...entry, create: { ...create, after: [earlier.id] } };
  });
  const first = late.flatMap(({ create, remove, caseOnly }) => {
    if (caseOnly)
      return [...(remove === null ? [] : [remove]), ...(create === null ? [] : [create])];
    return create === null || waits(create) ? [] : [create];
  });
  const last = late.flatMap((entry): ReadonlyArray<LabelWrites> => {
    if (entry.caseOnly) return [];
    const create = entry.create !== null && waits(entry.create) ? entry.create : null;
    return create === null && entry.remove === null ? [] : [{ ...entry, create }];
  });
  return [
    ...first,
    ...(lanes === null
      ? []
      : [
          {
            id: lanesId,
            key: lanes.read.key,
            base: { value: lanes.read.value, number: lanes.read.number },
            value: { ...objectValue(lanes.read.value), lanes: lanesJson(lanes.lanes) },
          },
        ]),
    ...loops.map((draft) => ({
      id: loopId(draft),
      key: entityKey("loop", draft.loop.name),
      base: { value: draft.read.value, number: draft.read.number },
      value: draft.value,
    })),
    ...ordered(last),
  ];
};

/** Returns the result of the save of loop `draft` in `results`, if it was sent. */
export const loopResult = (
  draft: LoopDraft,
  results: ReadonlyArray<SaveResult>,
): SaveResult | undefined => results.find(({ id }) => id === loopId(draft));

/**
 * Returns the label draft under `key` after a save with `results`: `null` once each of its writes
 * succeeded, and else what is left to write, with the first failure. A rename whose new label was
 * created but whose old label wasn't deleted leaves a draft that deletes the old one and keeps the
 * new name in `created`. A draft with no result, whose writes weren't sent, stays as it is.
 */
export const labelAfterSave = (
  key: string,
  draft: LabelDraft,
  results: ReadonlyArray<SaveResult>,
): LabelDraft | null => {
  const result = (id: string) => results.find((other) => other.id === id);
  const created = result(createId(key));
  const removed = result(removeId(key));
  if (created === undefined && removed === undefined) return draft;
  const renamed =
    draft.base !== null && draft.value !== null && draft.base.name !== draft.value.name;
  const value = created?._tag === "Saved" && (renamed || draft.base === null) ? null : draft.value;
  const base = removed?._tag === "Saved" ? null : draft.base;
  if (created?._tag === "Saved" && !renamed) return null;
  if (base === null && value === null) return null;
  const failure = [created, removed].find(
    (own): own is DraftFailure => own !== undefined && own._tag !== "Saved",
  );
  return {
    base,
    value,
    created:
      renamed && created?._tag === "Saved" && draft.value !== null && base !== null
        ? draft.value.name
        : draft.created,
    failure: failure ?? null,
  };
};

/** Returns the lanes draft after a save with `results`: `null` once saved, and else with the failure. */
export const lanesAfterSave = (
  draft: LanesDraft | null,
  results: ReadonlyArray<SaveResult>,
): LanesDraft | null => {
  const result = draft === null ? undefined : results.find(({ id }) => id === lanesId);
  if (draft === null || result === undefined) return draft;
  return result._tag === "Saved" ? null : { ...draft, failure: result };
};
