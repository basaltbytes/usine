import {
  doneLane,
  type Lane,
  labelLane,
  laneLabels,
  LaneName,
  standardLanes,
} from "@usine/config/board";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import type { BoardLaneView } from "@usine/orchestrator/operator";
import { Option, Schema } from "effect";

/** A standard label and the GitHub label chosen as its source, or `null` for none. */
export type LabelSlot = {
  readonly standard: GitHubLabelName;
  readonly source: GitHubLabelName | null;
};

/** A lane of the standard map: a state lane has no slots. */
export type StandardLaneDraft = { readonly lane: Lane; readonly slots: ReadonlyArray<LabelSlot> };

/** A label that the configuration declares or a loop references, offered as its own lane. */
type SuggestedLane = { readonly label: GitHubLabelName; readonly keep: boolean };

/** The choices of the lane step. */
export type LaneSetupDraft = {
  readonly lanes: ReadonlyArray<StandardLaneDraft>;
  readonly suggested: ReadonlyArray<SuggestedLane>;
};

/** A kept suggested lane whose label is the name of an earlier lane, and the name it takes. */
type RenamedLane = { readonly label: GitHubLabelName; readonly name: LaneName };

/** The lane map and the labels to declare that saving the lane step writes. */
export type LaneSetupWrite = {
  readonly lanes: ReadonlyArray<Lane>;
  readonly labels: ReadonlyArray<GitHubLabelName>;
  readonly renamed: ReadonlyArray<RenamedLane>;
};

const decodeLabelName = Schema.decodeUnknownOption(GitHubLabelName);

/**
 * Returns the names of `labels`, a repository's label catalog, that can be lane sources. Drops a
 * name that `GitHubLabelName` rejects, such as one longer than 50 characters.
 */
export const laneSourceLabels = (
  labels: ReadonlyArray<{ readonly name: string }>,
): ReadonlyArray<GitHubLabelName> =>
  labels.flatMap(({ name }) => Option.toArray(decodeLabelName(name)));

const standardLabels = new Set(standardLanes.flatMap(laneLabels).map(canonicalLabelName));

/**
 * Returns the labels that a board without a lane map shows as lanes and that the standard map
 * doesn't name: the labels that the configuration declares or a loop references.
 */
export const suggestedLabels = (
  lanes: ReadonlyArray<BoardLaneView>,
): ReadonlyArray<GitHubLabelName> =>
  lanes
    .filter(({ origin }) => origin === "proposed")
    .flatMap(laneLabels)
    .filter((label) => !standardLabels.has(canonicalLabelName(label)));

/**
 * Returns the default choices: each standard label's source is the repository label in `catalog`
 * with the same name regardless of case, or the standard label, which saving creates. Each
 * suggested lane is kept.
 */
export const initialLaneSetup = (
  catalog: ReadonlyArray<GitHubLabelName>,
  suggestions: ReadonlyArray<GitHubLabelName>,
): LaneSetupDraft => {
  const existing = new Map(catalog.map((label) => [canonicalLabelName(label), label]));
  return {
    lanes: standardLanes.map((lane) => ({
      lane,
      slots: laneLabels(lane).map((standard) => ({
        standard,
        source: existing.get(canonicalLabelName(standard)) ?? standard,
      })),
    })),
    suggested: suggestions.map((label) => ({ label, keep: true })),
  };
};

/** Returns `label`, or the first of `<label> (label)`, `<label> (label 2)`, … not in `taken`. */
const freeLaneName = (label: GitHubLabelName, taken: ReadonlySet<string>): string => {
  let name: string = label;
  for (let count = 1; taken.has(name.toLowerCase()); count += 1)
    name = count === 1 ? `${label} (label)` : `${label} (label ${count})`;
  return name;
};

/**
 * Returns the lane map that `draft` chooses, in board order with the kept suggested lanes before
 * Done, and the chosen labels that a repository in `catalogs` doesn't have. A lane whose slots are
 * all `null` is left out, and a label that an earlier lane uses isn't repeated. A kept suggested
 * lane whose label is the name of an earlier lane, regardless of case, takes a free name instead;
 * `renamed` lists those lanes.
 */
export const laneSetupWrite = (
  draft: LaneSetupDraft,
  catalogs: ReadonlyArray<ReadonlyArray<GitHubLabelName>>,
): LaneSetupWrite => {
  const used = new Set<string>();
  const names = new Set<string>();
  const take = (labels: ReadonlyArray<GitHubLabelName>): ReadonlyArray<GitHubLabelName> =>
    labels.filter((label) => {
      if (used.has(canonicalLabelName(label))) return false;
      used.add(canonicalLabelName(label));
      return true;
    });
  const standard = draft.lanes.flatMap(({ lane, slots }) => {
    const labels = take(slots.flatMap(({ source }) => source ?? []));
    if (slots.length > 0 && labels.length === 0) return [];
    names.add(lane.name.toLowerCase());
    return [slots.length > 0 ? labelLane(lane.name, labels) : lane];
  });
  const renamed: Array<RenamedLane> = [];
  const suggested = draft.suggested
    .filter(({ keep }) => keep)
    .flatMap(({ label }) => {
      const labels = take([label]);
      if (labels.length === 0) return [];
      const free = freeLaneName(label, names);
      const name = LaneName.make(free);
      names.add(free.toLowerCase());
      if (free !== label) renamed.push({ label, name });
      return [labelLane(name, labels)];
    });
  const done = standard.filter(({ name }) => name === doneLane.name);
  const lanes = [...standard.filter(({ name }) => name !== doneLane.name), ...suggested, ...done];
  const present = catalogs.map((catalog) => new Set(catalog.map(canonicalLabelName)));
  return {
    lanes,
    labels: lanes
      .flatMap(laneLabels)
      .filter((label) => present.some((catalog) => !catalog.has(canonicalLabelName(label)))),
    renamed,
  };
};
