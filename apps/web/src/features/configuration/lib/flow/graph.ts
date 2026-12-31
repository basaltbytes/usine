import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { ConfigurationView } from "@usine/api/configuration";
import { Option } from "effect";
import type { FlowLane } from "./lanes";
import type { LayoutLoop } from "./layout";
import {
  labelChanges,
  lineId,
  moments,
  rows,
  startId,
  targetItem,
  type FlowLoop,
  type ItemKind,
  type Labels,
  type Moment,
  type MomentId,
} from "./model";

/** A label of the Flow view's label row. */
export type FlowLabel = {
  readonly name: GitHubLabelName;
  /** The project lane whose sources include the label, or `null` for none. */
  readonly lane: string | null;
  /** The declared color, a six-digit hex without `#`, or `null` for none. */
  readonly color: string | null;
  /** The color of the label's node and lines: its declared color, or one of `accentPalette`. */
  readonly accent: string;
  readonly description: string | null;
};

/**
 * The accents of labels that declare no color, by position in the label order, so that two
 * neighbours differ. Each is a six-digit hex without `#`.
 */
export const accentPalette = [
  "0969da",
  "bf3989",
  "1a7f37",
  "bc4c00",
  "8250df",
  "1b7c83",
  "9a6700",
  "cf222e",
] as const;

/** What a label's note says: no loop uses it, or loops start on it and only people add it. */
export type LabelNote = "unused" | "by-hand";

/** A declared label's fields, as its configuration entity has them. */
export type LabelFields = {
  readonly name: GitHubLabelName;
  /** Six hex digits without `#`, or `null` to let GitHub choose the color. */
  readonly color: string | null;
  readonly description: string | null;
};

/** Returns the fields of a label that a project of the configuration view declares. */
export const labelFields = (label: Project["labels"][number]): LabelFields => ({
  name: label.name,
  color: Option.getOrNull(label.color),
  description: Option.getOrNull(label.description),
});

type Project = ConfigurationView["projects"][number];

/** Returns the loops of `project` in `configuration`: those named `<project>/<loop>`. */
export const projectLoops = (configuration: ConfigurationView, project: Project) =>
  configuration.loops.filter(({ name }) => name.startsWith(`${project.id}/`));

/**
 * Returns the quarantined loops of `project`: those whose file is in the project's folder, and
 * those that an upgrade quarantined from the store, whose file is `loops/<project>/<loop>.md`.
 */
export const projectQuarantined = (configuration: ConfigurationView, project: Project) =>
  configuration.quarantinedLoops.filter(
    ({ file }) =>
      file.startsWith(`projects/${project.id}/`) || file.startsWith(`loops/${project.id}/`),
  );

/** Whether two label names are one label: usine compares label names without case. */
export const sameLabel = (left: string, right: string) =>
  canonicalLabelName(left) === canonicalLabelName(right);

export const includesLabel = (labels: Labels, name: string) =>
  labels.some((label) => sameLabel(label, name));

/**
 * Returns the label row of `project`: the labels in its lanes in lane order, then the other
 * declared labels, then the labels that `loops` start on or add without declaring them. A lane
 * label that no one declares or uses is left out.
 */
export const labelRow = (
  project: { readonly lanes: ReadonlyArray<FlowLane> },
  declared: ReadonlyArray<LabelFields>,
  loops: ReadonlyArray<FlowLoop>,
): ReadonlyArray<FlowLabel> => {
  const lanes = project.lanes.flatMap(({ name, sources }) =>
    sources.flatMap((source) => ("label" in source ? [{ label: source.label, lane: name }] : [])),
  );
  const used = loops.flatMap((loop) => [
    ...loop.label,
    ...labelChanges(loop).flatMap(({ change }) => change.add),
  ]);
  const names = [...lanes.map(({ label }) => label), ...declared.map(({ name }) => name), ...used];
  return names
    .filter((name, index) => names.findIndex((other) => sameLabel(other, name)) === index)
    .filter(
      (name) => declared.some((label) => sameLabel(label.name, name)) || includesLabel(used, name),
    )
    .map((name, index) => {
      const label = declared.find((entry) => sameLabel(entry.name, name));
      const color = label?.color ?? null;
      return {
        name,
        lane: lanes.find(({ label: lane }) => sameLabel(lane, name))?.lane ?? null,
        color,
        accent: color ?? accentPalette[index % accentPalette.length] ?? accentPalette[0],
        description: label?.description ?? null,
      };
    });
};

/** How the loops use one label. */
export type LabelUsage = {
  /** The loops that start on it. */
  readonly starts: ReadonlyArray<FlowLoop>;
  /** The loops that skip items with it. */
  readonly skips: ReadonlyArray<FlowLoop>;
  /** The moments that add it, with their loop. */
  readonly adds: ReadonlyArray<{ readonly loop: FlowLoop; readonly moment: Moment }>;
  /** The moments that remove it, with their loop. */
  readonly removes: ReadonlyArray<{ readonly loop: FlowLoop; readonly moment: Moment }>;
  /** The loops with a `github.labels` effect that adds or removes it, at any moment. */
  readonly effects: ReadonlyArray<FlowLoop>;
};

/** Returns how `loops` use label `name`. */
export const labelUsage = (name: string, loops: ReadonlyArray<FlowLoop>): LabelUsage => {
  const at = (key: "add" | "remove") =>
    loops.flatMap((loop) =>
      moments(loop)
        .filter((moment) => includesLabel(moment.change[key], name))
        .map((moment) => ({ loop, moment })),
    );
  return {
    starts: loops.filter((loop) => includesLabel(loop.label, name)),
    skips: loops.filter((loop) => includesLabel(loop.without, name)),
    adds: at("add"),
    removes: at("remove"),
    effects: loops.filter((loop) =>
      loop.effects.some(({ add, remove }) => includesLabel([...add, ...remove], name)),
    ),
  };
};

/** Returns the names of the loops in `usage`, each once, in loop order. */
export const usageLoops = (usage: LabelUsage): ReadonlyArray<LoopName> => [
  ...new Set([
    ...usage.starts.map(({ name }) => name),
    ...usage.skips.map(({ name }) => name),
    ...[...usage.adds, ...usage.removes].map(({ loop }) => loop.name),
    ...usage.effects.map(({ name }) => name),
  ]),
];

/** Returns the note above label `name`, or `null` when loops add it. */
export const labelNote = (name: string, loops: ReadonlyArray<FlowLoop>): LabelNote | null => {
  const changes = loops.flatMap((loop) => labelChanges(loop).map(({ change }) => change));
  const added = changes.some(({ add }) => includesLabel(add, name));
  const started = loops.some((loop) => includesLabel(loop.label, name));
  if (added) return null;
  if (started) return "by-hand";
  return changes.some(({ remove }) => includesLabel(remove, name)) ? null : "unused";
};

/**
 * Returns the kinds of item that carry label `name`, issue first: a loop's start labels and its
 * changes are on the item that its trigger names, except the ones on the pull request when CI
 * passes and on the issues that a run opened. A label that no loop starts on, adds, or removes has
 * none.
 */
export const labelItems = (
  name: string,
  loops: ReadonlyArray<FlowLoop>,
): ReadonlyArray<ItemKind> => {
  const kinds = new Set(
    loops.flatMap((loop) => [
      ...(includesLabel(loop.label, name) ? [loop.kind] : []),
      ...labelChanges(loop)
        .filter(
          ({ change }) => includesLabel(change.add, name) || includesLabel(change.remove, name),
        )
        .map(({ target }) => targetItem(loop, target)),
    ]),
  );
  return (["issue", "pr"] as const).filter((kind) => kinds.has(kind));
};

/** Returns the index in `row` of the first label that `loop` starts on, or `null` for none. */
const homeIndex = (row: ReadonlyArray<FlowLabel>, loop: FlowLoop): number | null => {
  const index = row.findIndex(({ name }) => includesLabel(loop.label, name));
  return index === -1 ? null : index;
};

/** Returns the labels that `loop` starts on other than the one it is under. */
export const otherStartLabels = (row: ReadonlyArray<FlowLabel>, loop: FlowLoop): Labels => {
  const home = row[homeIndex(row, loop) ?? -1];
  return loop.label.filter((label) => home === undefined || !sameLabel(label, home.name));
};

/** A row of a loop node, whose editor can be open. */
export type RowKey = { readonly loop: LoopName; readonly moment: MomentId };

/** Returns the rows of `loop`'s node while the editor of row `open` is open. */
export const nodeRows = (loop: FlowLoop, open: RowKey | null) =>
  rows(loop, open?.loop === loop.name ? open.moment : null);

/** Returns the layout input of `loops` under the label row `row`. */
export const layoutLoops = (
  row: ReadonlyArray<FlowLabel>,
  loops: ReadonlyArray<FlowLoop>,
  open: RowKey | null = null,
): ReadonlyArray<LayoutLoop> =>
  loops.map((loop) => ({
    id: loop.name,
    starts: row.flatMap(({ name }, index) => {
      const label = loop.label.find((own) => sameLabel(own, name));
      return label === undefined ? [] : [{ id: startId(loop.name, label), label: index }];
    }),
    chipLines: (otherStartLabels(row, loop).length > 0 ? 1 : 0) + (loop.without.length > 0 ? 1 : 0),
    rows: nodeRows(loop, open).map((moment) => ({
      id: moment.id,
      lines: moment.change.add.flatMap((label) => {
        const target = row.findIndex(({ name }) => sameLabel(name, label));
        return target === -1 ? [] : [{ id: lineId(loop.name, moment.id, label), target }];
      }),
    })),
  }));
