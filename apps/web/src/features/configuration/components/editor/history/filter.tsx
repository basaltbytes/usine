import {
  ArrowsClockwiseIcon,
  BookBookmarkIcon,
  GearSixIcon,
  HardDrivesIcon,
  KanbanIcon,
  PuzzlePieceIcon,
  RobotIcon,
  TagIcon,
  UsersIcon,
  type Icon,
} from "@phosphor-icons/react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ConfigurationEntityKey, ConfigurationEntityKind } from "@usine/core/configuration";
import type { ConfigurationView } from "@usine/api/configuration";
import { FilterBar } from "~/components/filter/bar";
import type { FilterField } from "~/components/filter/field";
import { entityKey, inProject } from "~/features/configuration/lib/entities";
import { historyCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";

const fieldKinds: ReadonlyArray<readonly [ConfigurationEntityKind, Icon]> = [
  ["loop", ArrowsClockwiseIcon],
  ["agent", RobotIcon],
  ["worker", HardDrivesIcon],
  ["project", KanbanIcon],
  ["repository", BookBookmarkIcon],
  ["label", TagIcon],
  ["binding", UsersIcon],
  ["rule", RobotIcon],
  ["settings", GearSixIcon],
  ["plugin", PuzzlePieceIcon],
];

const identifiers = (
  kind: ConfigurationEntityKind,
  configuration: ConfigurationView,
): readonly string[] => {
  switch (kind) {
    case "loop":
      return configuration.loops.map(({ name }) => name);
    case "agent":
      return configuration.agents.map(({ name }) => name);
    case "worker":
      return configuration.workers.map(({ name }) => name);
    case "project":
      return configuration.projects.map(({ id }) => id);
    case "repository":
      return configuration.repositories.map(({ name }) => name);
    case "label":
      return configuration.projects.flatMap(({ id, labels }) =>
        labels.map(({ name }) => `${id}/${name}`),
      );
    case "rule":
      return configuration.rules.map(({ name }) => name);
    case "binding":
      return configuration.bindings.map(({ name }) => name);
    case "settings":
      return ["instance"];
    // The configuration view doesn't list plugins; a filter from the URL names one.
    case "plugin":
      return [];
  }
};

/** The kinds of entity that a project has. */
const projectKinds: ReadonlyArray<ConfigurationEntityKind> = [
  "loop",
  "label",
  "rule",
  "project",
  "repository",
  "binding",
];

type HistoryFilterProps = {
  readonly entity?: ConfigurationEntityKey | undefined;
  /** Offers only the entities of this project. */
  readonly project?: string | undefined;
};

export const HistoryFilter = ({ entity, project }: HistoryFilterProps) => {
  const { data } = useSuspenseQuery(configurationQuery());
  const navigate = useNavigate();
  const kinds = fieldKinds.filter(([kind]) => project === undefined || projectKinds.includes(kind));
  const fields: readonly FilterField<ConfigurationEntityKind>[] = kinds.map(([kind, icon]) => {
    const names = identifiers(kind, data).filter(
      (name) => project === undefined || inProject(data, project, entityKey(kind, name)),
    );
    // A filter from the URL can name an entity that no longer exists.
    const missing =
      entity?.kind === kind && !names.includes(entity.identifier) ? [entity.identifier] : [];
    return {
      id: kind,
      label: historyCopy.kinds[kind],
      icon,
      options: [...names, ...missing].map((name) => ({ value: name, label: name })),
    };
  });
  return (
    <FilterBar
      fields={fields}
      value={entity === undefined ? [] : [{ field: entity.kind, value: entity.identifier }]}
      onValueChange={(next) => {
        const latest = next.at(-1);
        const key = latest === undefined ? undefined : entityKey(latest.field, latest.value);
        void navigate({
          to: ".",
          search: key === undefined ? {} : { kind: key.kind, identifier: key.identifier },
        });
      }}
    />
  );
};
