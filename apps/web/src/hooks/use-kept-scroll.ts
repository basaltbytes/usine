import { useMatch } from "@tanstack/react-router";
import type { VirtualItem } from "@tanstack/react-virtual";
import { createContext, useContext } from "react";

export type KeptScroll = {
  readonly left: number;
  readonly top: number;
  /** The measured rows of a virtualized area. Without them, the same position shows other rows. */
  readonly rows: Array<VirtualItem>;
};

const atTop: KeptScroll = { left: 0, top: 0, rows: [] };

/**
 * The last position of each scrolling area of the list pages. The root route creates it, so it lasts
 * until the browser loads the app again. Outside the root route, no position is kept.
 */
export const KeptScrollContext = createContext<Map<string, KeptScroll> | null>(null);

/**
 * Keeps the scroll position of `area` on the current list page, for the next time that the page
 * opens. Each page of a route with other params or loader dependencies has its own. Call `keep` in
 * the `ref` of the scrolling element, and return its cleanup: it scrolls the element to the kept
 * position, or to its top. `kept` reads that position, for a virtualizer.
 */
export const useKeptScroll = (area: string) => {
  const positions = useContext(KeptScrollContext);
  const page = useMatch({ strict: false, shouldThrow: false, select: ({ id }) => id });
  const key = `${page} ${area}`;
  const kept = () => positions?.get(key) ?? atTop;
  return {
    kept,
    keep: (scroller: HTMLElement | null, rows?: () => Array<VirtualItem>) => {
      if (scroller === null || positions === null) return;
      const { left, top } = kept();
      scroller.scrollTo({ left, top, behavior: "instant" });
      const note = () =>
        void positions.set(key, {
          ...kept(),
          left: scroller.scrollLeft,
          top: scroller.scrollTop,
        });
      scroller.addEventListener("scroll", note, { passive: true });
      return () => {
        scroller.removeEventListener("scroll", note);
        if (rows !== undefined) positions.set(key, { ...kept(), rows: rows() });
      };
    },
  };
};
