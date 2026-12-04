import { GitHubLabelName } from "@usine/core/label";
import { Option, Schema } from "effect";
import { objectValue } from "~/lib/configuration/json";
import { sameLabel } from "./graph";

/** A source of a project lane: the items with a label, or the items in a state. */
export type FlowLaneSource = { readonly label: GitHubLabelName } | { readonly state: string };

/** A lane of the project, a column of its board, as the project's form JSON has it. */
export type FlowLane = { readonly name: string; readonly sources: ReadonlyArray<FlowLaneSource> };

const LanesJson = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    sources: Schema.Array(
      Schema.Union([
        Schema.Struct({ label: GitHubLabelName }),
        Schema.Struct({ state: Schema.String }),
      ]),
    ),
  }),
);

/** Returns the lanes of a project's form JSON, or `None` when they don't read as lanes. */
export const readLanes = (project: Schema.Json): Option.Option<ReadonlyArray<FlowLane>> =>
  Schema.decodeUnknownOption(LanesJson)(objectValue(project).lanes ?? []);

/** Returns `lanes` as the form JSON of a project's `lanes`. */
export const lanesJson = (lanes: ReadonlyArray<FlowLane>): Schema.JsonArray =>
  lanes.map(({ name, sources }) => ({
    name,
    sources: sources.map((source) =>
      "label" in source ? { label: source.label } : { state: source.state },
    ),
  }));

const hasLabel = (source: FlowLaneSource, name: string) =>
  "label" in source && sameLabel(source.label, name);

const laneIndex = (lanes: ReadonlyArray<FlowLane>, name: string) =>
  lanes.findIndex(({ sources }) => sources.some((source) => hasLabel(source, name)));

/** Returns the name of the lane whose sources include label `name`, or `null` for none. */
export const laneOf = (lanes: ReadonlyArray<FlowLane>, name: string): string | null =>
  lanes[laneIndex(lanes, name)]?.name ?? null;

/** Returns the labels that the sources of `lanes` name, in board order. */
export const laneLabels = (lanes: ReadonlyArray<FlowLane>): ReadonlyArray<GitHubLabelName> =>
  lanes.flatMap(({ sources }) =>
    sources.flatMap((source) => ("label" in source ? [source.label] : [])),
  );

/** Returns the names of the lanes that have a label source, in board order. */
export const labelLaneNames = (lanes: ReadonlyArray<FlowLane>): ReadonlyArray<string> =>
  lanes
    .filter(({ sources }) => sources.some((source) => "label" in source))
    .map(({ name }) => name);

/** Returns `lanes` without label `name`. A lane left without a source is removed. */
export const withoutLaneLabel = (
  lanes: ReadonlyArray<FlowLane>,
  name: string,
): ReadonlyArray<FlowLane> =>
  lanes.flatMap((lane) => {
    const sources = lane.sources.filter((source) => !hasLabel(source, name));
    if (sources.length === lane.sources.length) return [lane];
    return sources.length === 0 ? [] : [{ ...lane, sources }];
  });

/** Returns `lanes` with label `from` named `to` in the lane that has it. */
export const renameLaneLabel = (
  lanes: ReadonlyArray<FlowLane>,
  from: string,
  to: GitHubLabelName,
): ReadonlyArray<FlowLane> =>
  laneIndex(lanes, from) === -1
    ? lanes
    : lanes.map((lane) => ({
        ...lane,
        sources: lane.sources.map((source) => (hasLabel(source, from) ? { label: to } : source)),
      }));

/**
 * Returns `lanes` with label `name` in the lane named `lane`, or in no lane for `null`. The label
 * joins the end of a lane that exists. A new lane takes the place of the label's lane, or comes
 * after it when that lane keeps other sources, or else after the last lane with a label source.
 */
export const withLaneLabel = (
  lanes: ReadonlyArray<FlowLane>,
  name: GitHubLabelName,
  lane: string | null,
): ReadonlyArray<FlowLane> => {
  const index = laneIndex(lanes, name);
  const current = lanes[index]?.name ?? null;
  if (current === lane) return lanes;
  const rest = withoutLaneLabel(lanes, name);
  if (lane === null) return rest;
  const source = { label: name };
  if (rest.some((other) => other.name === lane))
    return rest.map((other) =>
      other.name === lane ? { ...other, sources: [...other.sources, source] } : other,
    );
  const kept = rest.some((other) => other.name === current);
  const lastWithLabel = rest.reduce(
    (last, { sources }, at) => (sources.some((other) => "label" in other) ? at : last),
    -1,
  );
  const at = index === -1 ? lastWithLabel + 1 : kept ? index + 1 : index;
  return [...rest.slice(0, at), { name: lane, sources: [source] }, ...rest.slice(at)];
};
