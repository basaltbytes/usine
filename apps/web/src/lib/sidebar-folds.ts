import { Schema } from "effect";
import { browserArchive } from "~/lib/browser-archive";

const maximumFolds = 200;
const SidebarFold = Schema.Union([
  Schema.Literal("instance"),
  Schema.TemplateLiteral(["project:", Schema.String]),
]);
/** A part of the sidebar that folds: the Instance section, or what a project lists. */
export type SidebarFold = typeof SidebarFold.Type;

const SidebarFolds = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(2), folded: Schema.Array(SidebarFold) }),
);

/**
 * Stores what the member folded in the sidebar of this browser, for the 200 most recent folds. See
 * `browserArchive` for corrupt data and denied storage.
 */
export const sidebarFoldMemory = (storage: () => Pick<Storage, "getItem" | "setItem">) => {
  const archive = browserArchive<typeof SidebarFolds.Type, SidebarFold>(
    {
      key: "usine:sidebar-folds:v2",
      schema: SidebarFolds,
      entries: ({ folded }) => folded,
      document: (folded) => ({ version: 2, folded }),
      maximumEntries: maximumFolds,
      maximumSize: 32_000,
      span: "SidebarFold",
      label: "Sidebar fold storage",
    },
    storage,
  );
  return {
    /** Returns what is folded; everything else is open. */
    read: (): ReadonlyArray<SidebarFold> => archive.read({}, (folded) => folded, []),
    write: (fold: SidebarFold, folded: boolean): void =>
      archive.update({ fold }, (saved) => {
        const others = saved.filter((entry) => entry !== fold);
        return folded ? [fold, ...others] : others;
      }),
  };
};
