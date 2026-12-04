import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { ConfigurationView } from "@usine/orchestrator/operator";
import { Option } from "effect";
import type { LayoutLoop } from "./layout";
import { lineId, rows, type FlowLoop, type Labels, type MomentId } from "./model";

/** A label of the Flow view's label row. */
export type FlowLabel = {
  readonly name: GitHubLabelName;
  /** The project lane whose sources include the label, or `null` for none. */
  readonly lane: string | null;
  readonly color: string | null;
  readonly description: string | null;
};

/** What a label's note says: no loop uses it, or loops start on it and only people add it. */
export type LabelNote = "unused" | "by-hand";

type Project = ConfigurationView["projects"][number];
type DeclaredLabels = ConfigurationView["labels"];

/** Returns the project `requested`, or else the first project with loops, or else the first. */
export const flowProject = (
  configuration: ConfigurationView,
  requested: string | undefined,
): Project | undefined =>
  configuration.projects.find(({ id }) => id === requested) ??
  configuration.projects.find(({ id }) =>
    configuration.loops.some(({ name }) => name.startsWith(`${id}/`)),
  ) ??
  configuration.projects[0];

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

const same = (left: string, right: string) =>
  canonicalLabelName(left) === canonicalLabelName(right);

export const includesLabel = (labels: Labels, name: string) =>
  labels.some((label) => same(label, name));

/**
 * Returns the label row of `project`: the labels in its lanes in lane order, then the other
 * declared labels, then the labels that `loops` start on or add without declaring them. A lane
 * label that no one declares or uses is left out.
 */
export const labelRow = (
  project: Project,
  declared: DeclaredLabels,
  loops: ReadonlyArray<FlowLoop>,
): ReadonlyArray<FlowLabel> => {
  const lanes = project.lanes.flatMap(({ name, sources }) =>
    sources.flatMap((source) => ("label" in source ? [{ label: source.label, lane: name }] : [])),
  );
  const used = loops.flatMap((loop) => [
    ...loop.label,
    ...rows(loop).flatMap(({ change }) => change.add),
  ]);
  const names = [...lanes.map(({ label }) => label), ...declared.map(({ name }) => name), ...used];
  return names
    .filter((name, index) => names.findIndex((other) => same(other, name)) === index)
    .filter((name) => declared.some((label) => same(label.name, name)) || includesLabel(used, name))
    .map((name) => {
      const label = declared.find((entry) => same(entry.name, name));
      return {
        name,
        lane: lanes.find(({ label: lane }) => same(lane, name))?.lane ?? null,
        color: label === undefined ? null : Option.getOrNull(label.color),
        description: label === undefined ? null : Option.getOrNull(label.description),
      };
    });
};

/** Returns the note above label `name`, or `null` when loops add it. */
export const labelNote = (name: string, loops: ReadonlyArray<FlowLoop>): LabelNote | null => {
  const changes = loops.flatMap((loop) => rows(loop).map(({ change }) => change));
  const added = changes.some(({ add }) => includesLabel(add, name));
  const started = loops.some((loop) => includesLabel(loop.label, name));
  if (added) return null;
  if (started) return "by-hand";
  return changes.some(({ remove }) => includesLabel(remove, name)) ? null : "unused";
};

/** Returns the index in `row` of the first label that `loop` starts on, or `null` for none. */
const homeIndex = (row: ReadonlyArray<FlowLabel>, loop: FlowLoop): number | null => {
  const index = row.findIndex(({ name }) => includesLabel(loop.label, name));
  return index === -1 ? null : index;
};

/** Returns the labels that `loop` starts on other than the one it is under. */
export const otherStartLabels = (row: ReadonlyArray<FlowLabel>, loop: FlowLoop): Labels => {
  const home = row[homeIndex(row, loop) ?? -1];
  return loop.label.filter((label) => home === undefined || !same(label, home.name));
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
    home: homeIndex(row, loop),
    chipLines: (otherStartLabels(row, loop).length > 0 ? 1 : 0) + (loop.without.length > 0 ? 1 : 0),
    rows: nodeRows(loop, open).map((moment) => ({
      id: moment.id,
      lines: moment.change.add.flatMap((label) => {
        const target = row.findIndex(({ name }) => same(name, label));
        return target === -1 ? [] : [{ id: lineId(loop.name, moment.id, label), target }];
      }),
    })),
  }));
