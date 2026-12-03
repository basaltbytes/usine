import {
  LabelLaneSource,
  Lane,
  LaneName,
  type LaneSource,
  standardLanes,
} from "@usine/config/board";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import type { BoardLaneView } from "@usine/orchestrator/operator";

/** A standard label and the GitHub label chosen as its source, or `null` for none. */
export type LabelSlot = { readonly standard: GitHubLabelName; readonly source: string | null };

/** A lane of the standard map: a state lane has no slots. */
export type StandardLaneDraft = { readonly lane: Lane; readonly slots: ReadonlyArray<LabelSlot> };

/** A label that the configuration declares or a loop references, offered as its own lane. */
export type SuggestedLane = { readonly label: GitHubLabelName; readonly keep: boolean };

/** The choices of the lane step. */
export type LaneSetupDraft = {
  readonly lanes: ReadonlyArray<StandardLaneDraft>;
  readonly suggested: ReadonlyArray<SuggestedLane>;
};

/** The lane map and the labels to declare that saving the lane step writes. */
export type LaneSetupWrite = {
  readonly lanes: ReadonlyArray<Lane>;
  readonly labels: ReadonlyArray<GitHubLabelName>;
};

const labelsOf = (sources: ReadonlyArray<LaneSource>): ReadonlyArray<GitHubLabelName> =>
  sources.flatMap((source) => ("label" in source ? [source.label] : []));

const standardLabels = new Set(
  standardLanes.flatMap(({ sources }) => labelsOf(sources)).map(canonicalLabelName),
);

/**
 * Returns the labels that a board without a lane map shows as lanes and that the standard map
 * doesn't name: the labels that the configuration declares or a loop references.
 */
export const suggestedLabels = (
  lanes: ReadonlyArray<BoardLaneView>,
): ReadonlyArray<GitHubLabelName> =>
  lanes
    .filter(({ origin }) => origin === "proposed")
    .flatMap(({ sources }) => labelsOf(sources))
    .filter((label) => !standardLabels.has(canonicalLabelName(label)));

/**
 * Returns the default choices: each standard label's source is the repository label with the same
 * name regardless of case, or the standard label, which saving creates. Each suggested lane is
 * kept.
 */
export const initialLaneSetup = (
  catalog: ReadonlyArray<string>,
  suggestions: ReadonlyArray<GitHubLabelName>,
): LaneSetupDraft => {
  const existing = new Map(catalog.map((label) => [canonicalLabelName(label), label]));
  return {
    lanes: standardLanes.map((lane) => ({
      lane,
      slots: labelsOf(lane.sources).map((standard) => ({
        standard,
        source: existing.get(canonicalLabelName(standard)) ?? standard,
      })),
    })),
    suggested: suggestions.map((label) => ({ label, keep: true })),
  };
};

/**
 * Returns the lane map that `draft` chooses, in board order with the kept suggested lanes before
 * Done, and the chosen labels that a repository in `catalogs` doesn't have. A lane whose slots are
 * all `null` is left out, and a label that an earlier lane uses isn't repeated.
 */
export const laneSetupWrite = (
  draft: LaneSetupDraft,
  catalogs: ReadonlyArray<ReadonlyArray<string>>,
): LaneSetupWrite => {
  const used = new Set<string>();
  const names = new Set<string>();
  const take = (labels: ReadonlyArray<string>): ReadonlyArray<GitHubLabelName> =>
    labels.flatMap((label) => {
      if (used.has(canonicalLabelName(label))) return [];
      used.add(canonicalLabelName(label));
      return [GitHubLabelName.make(label)];
    });
  const labelLane = (name: string, labels: ReadonlyArray<GitHubLabelName>): ReadonlyArray<Lane> => {
    if (labels.length === 0 || names.has(name.toLowerCase())) return [];
    names.add(name.toLowerCase());
    return [
      Lane.make({
        name: LaneName.make(name),
        sources: labels.map((label) => LabelLaneSource.make({ label })),
      }),
    ];
  };
  const standard = draft.lanes.flatMap(({ lane, slots }) => {
    if (slots.length > 0)
      return labelLane(lane.name, take(slots.flatMap(({ source }) => source ?? [])));
    names.add(lane.name.toLowerCase());
    return [lane];
  });
  const suggested = draft.suggested
    .filter(({ keep }) => keep)
    .flatMap(({ label }) => labelLane(label, take([label])));
  // The standard map ends with Done.
  const lanes = [...standard.slice(0, -1), ...suggested, ...standard.slice(-1)];
  const present = catalogs.map((catalog) => new Set(catalog.map(canonicalLabelName)));
  return {
    lanes,
    labels: lanes
      .flatMap(({ sources }) => labelsOf(sources))
      .filter((label) => present.some((catalog) => !catalog.has(canonicalLabelName(label)))),
  };
};
