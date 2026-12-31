import type { GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { ConfigurationEntityView, StreamView } from "@usine/api/configuration";
import { Result, type Schema } from "effect";
import { fieldValue, stringValue, withField } from "~/features/configuration/lib/forms";
import { streamNamed } from "~/lib/configuration/capabilities";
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
  /** The form JSON that Save writes. */
  readonly value: Schema.JsonObject;
  /**
   * `value` with the fields that the loop's stream refuses, such as the labels of a loop that was
   * switched to a stream without them. They return when the member switches the stream back.
   */
  readonly entered: Schema.JsonObject;
  readonly failure: DraftFailure | null;
};

/** One change of a draft: a label edit, or a new value for the field at `path` of the form JSON. */
export type DraftChange =
  | { readonly _tag: "Labels"; readonly edit: LoopEdit }
  | { readonly _tag: "Field"; readonly path: string; readonly value: Schema.Json | undefined };

const none: Schema.JsonObject = { _tag: "None" };

const isSome = (value: Schema.Json | undefined) => objectValue(value)._tag === "Some";

const streamOf = (value: Schema.JsonObject, streams: ReadonlyArray<StreamView>) =>
  streamNamed(streams, stringValue(fieldValue(value, "trigger.on")));

/**
 * Returns `entered` with an empty `labels.onGreen` when it has a CI policy and no `onGreen`, on a
 * stream whose loops must then declare one.
 */
const withGreen = (
  entered: Schema.JsonObject,
  stream: StreamView | undefined,
): Schema.JsonObject => {
  const labels = objectValue(objectValue(entered.labels).value);
  if (
    stream?.loopKeys.includes("labels") !== true ||
    !isSome(entered.ci) ||
    labels.onGreen !== undefined
  )
    return entered;
  const onGreen = { add: [], remove: [] };
  return { ...entered, labels: { _tag: "Some", value: { ...labels, onGreen } } };
};

/** Returns form JSON `labels` without the changes that `stream` or a missing CI policy rules out. */
const allowedLabels = (
  labels: Schema.JsonObject,
  { stream, ci }: { readonly stream: StreamView; readonly ci: Schema.Json | undefined },
): Schema.JsonObject => {
  const { onGreen, ...rest } = labels;
  if (onGreen === undefined || !isSome(ci)) return rest;
  const { pullRequest, ...item } = objectValue(onGreen);
  return stream.pullRequest || pullRequest === undefined
    ? { ...rest, onGreen: item }
    : { ...rest, onGreen: { ...item, pullRequest } };
};

/**
 * Returns `entered` without the fields that the server refuses on `stream`: trigger labels where
 * events carry none, the keys that it doesn't list, `labels.onGreen` without a CI policy, and its
 * pull request change where the item is the pull request. Every field stays on an unlisted stream.
 */
const allowedForm = (
  entered: Schema.JsonObject,
  stream: StreamView | undefined,
): Schema.JsonObject => {
  if (stream === undefined) return entered;
  const trigger = objectValue(entered.trigger);
  const { label: _label, without: _without, ...unlabeled } = trigger;
  const refused = (["labels", "ci", "check"] as const).filter(
    (key) => !stream.loopKeys.includes(key) && isSome(entered[key]),
  );
  const form: Schema.JsonObject = {
    ...entered,
    trigger: stream.labels ? trigger : unlabeled,
    ...Object.fromEntries(refused.map((key) => [key, none])),
  };
  if (!isSome(form.labels)) return form;
  const labels = objectValue(objectValue(form.labels).value);
  return {
    ...form,
    labels: { _tag: "Some", value: allowedLabels(labels, { stream, ci: form.ci }) },
  };
};

/**
 * Returns the loop of a draft with the labels of the fields that its stream refuses too, so that a
 * renamed label is found in them.
 */
export const enteredLoop = (
  { entered, loop }: Pick<LoopDraft, "entered" | "loop">,
  streams: ReadonlyArray<StreamView>,
): FlowLoop => Result.getOrElse(readFlowLoop(entered, streams), () => loop);

/** Returns what the member entered in a draft after `change`. */
const applyChange = (
  draft: Pick<LoopDraft, "entered" | "loop">,
  change: DraftChange,
  streams: ReadonlyArray<StreamView>,
): Schema.JsonObject => {
  if (change._tag === "Field") return withField(draft.entered, change.path, change.value);
  return writeFlowLoop(draft.entered, applyEdit(enteredLoop(draft, streams), change.edit));
};

/**
 * Whether Save has something to write for `draft`. A draft that holds only fields that the loop's
 * stream refuses has nothing to save, and still brings them back with their stream. A stale draft
 * counts until it is reloaded.
 */
export const isUnsaved = ({ value, read, failure }: LoopDraft): boolean =>
  failure !== null || !sameJson(value, read.value);

/**
 * Returns the loops in `drafts` whose draft has nothing to save and began from another value than
 * the page has in `stored` now. Such a draft would hide the change from a rename and the next edit.
 */
export const supersededLoops = (
  drafts: ReadonlyMap<LoopName, LoopDraft>,
  stored: ReadonlyArray<StoredLoop>,
): ReadonlyArray<LoopName> =>
  stored.flatMap(({ read, loop: { name } }) => {
    const draft = drafts.get(name);
    return draft === undefined || isUnsaved(draft) || sameJson(draft.read.value, read.value)
      ? []
      : [name];
  });

/**
 * Returns the draft of `stored` after `change`, or `null` when what the member entered is the read
 * again. A form that no longer reads as a loop keeps the last loop that it read as, so that the
 * canvas and the label editors stay. A draft that a save found stale stays, with its failure, until
 * it is reloaded. `streams` tells which stream a changed `trigger.on` names.
 */
export const editDraft = (
  draft: LoopDraft | undefined,
  stored: StoredLoop,
  change: DraftChange,
  streams: ReadonlyArray<StreamView>,
): LoopDraft | null => {
  const read = objectValue(stored.read.value);
  const current = draft ?? { ...stored, value: read, entered: read, failure: null };
  const stale = current.failure?._tag === "Stale" ? current.failure : null;
  const changed = applyChange(current, change, streams);
  const stream = streamOf(changed, streams);
  const entered = withGreen(changed, stream);
  const value = allowedForm(entered, stream);
  const loop = Result.getOrElse(readFlowLoop(value, streams), () => current.loop);
  return stale === null && sameJson(entered, current.read.value)
    ? null
    : { ...current, value, entered, loop, failure: stale };
};

/** A label name that changes to another in the loops that use it. */
type Rename = { readonly from: GitHubLabelName; readonly to: GitHubLabelName };

const renameChange = ({ from, to }: Rename): DraftChange => ({
  _tag: "Labels",
  edit: { _tag: "RenameLabel", from, to },
});

/**
 * Returns the draft of the loop that `read` holds with each of `renames` applied and no other
 * change, or `null` when the loop uses none of the renamed labels or `read` doesn't hold a loop.
 * Reload loop uses it, so that a reloaded loop keeps the label renames of the page.
 */
export const reloadedDraft = (
  read: ConfigurationEntityView,
  renames: ReadonlyArray<Rename>,
  streams: ReadonlyArray<StreamView>,
): LoopDraft | null => {
  const loop = readFlowLoop(read.value, streams);
  if (Result.isFailure(loop)) return null;
  const stored = { read, loop: loop.success };
  return renames.reduce<LoopDraft | null>(
    (draft, rename) => editDraft(draft ?? undefined, stored, renameChange(rename), streams),
    null,
  );
};

/**
 * Returns `drafts` with label `from` named `to` in every draft, also in the fields that its stream
 * refuses. A draft that is then its read is dropped.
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
