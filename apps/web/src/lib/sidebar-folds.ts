import { Schema } from "effect";
import { browserArchive } from "~/lib/browser-archive";

const SidebarGroupName = Schema.Literals(["running"]);
/** A group of the sidebar that its header folds. */
export type SidebarGroupName = typeof SidebarGroupName.Type;

const GroupFold = Schema.Struct({ group: SidebarGroupName, folded: Schema.Boolean });
type GroupFold = typeof GroupFold.Type;
const GroupFolds = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), groups: Schema.Array(GroupFold) }),
);

/** Stores which groups of the sidebar the member folded in this browser. */
export const sidebarFoldMemory = (storage: () => Pick<Storage, "getItem" | "setItem">) => {
  const archive = browserArchive<typeof GroupFolds.Type, GroupFold>(
    {
      key: "usine:sidebar-folds:v1",
      schema: GroupFolds,
      entries: ({ groups }) => groups,
      document: (groups) => ({ version: 1, groups }),
      maximumEntries: SidebarGroupName.literals.length,
      maximumSize: 1_000,
      span: "SidebarFold",
      label: "Sidebar fold storage",
    },
    storage,
  );
  return {
    /** Returns whether `group` is folded; a group that nobody folded is open. */
    read: (group: SidebarGroupName): boolean =>
      archive.read(
        { group },
        (groups) => groups.find((entry) => entry.group === group)?.folded ?? false,
        false,
      ),
    write: (group: SidebarGroupName, folded: boolean): void =>
      archive.update({ group }, (groups) => [
        { group, folded },
        ...groups.filter((entry) => entry.group !== group),
      ]),
  };
};
