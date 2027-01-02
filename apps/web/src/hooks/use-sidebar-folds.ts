import { useState } from "react";
import { type SidebarFold, sidebarFoldMemory } from "~/lib/sidebar-folds";

const memory = sidebarFoldMemory(() => window.localStorage);

/**
 * Returns whether a part of the sidebar is open, and a setter that saves the member's choice in
 * this browser. A part that nobody folded is open.
 */
export const useSidebarFolds = () => {
  const [folded, setFolded] = useState<ReadonlyArray<SidebarFold>>(memory.read);
  return {
    isOpen: (fold: SidebarFold): boolean => !folded.includes(fold),
    setOpen: (fold: SidebarFold, open: boolean): void => {
      setFolded((saved) => {
        const others = saved.filter((entry) => entry !== fold);
        return open ? others : [fold, ...others];
      });
      memory.write(fold, !open);
    },
  };
};
