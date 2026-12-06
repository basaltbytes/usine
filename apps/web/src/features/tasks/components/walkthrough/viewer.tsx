import { Walkthrough, type WalkthroughHost } from "@balade/viewer";
import type { Schema, Types } from "effect";
import { useRef } from "react";
import "@balade/viewer/viewer.css";
import "~/features/tasks/components/balade.css";

type WalkthroughViewerProps = {
  /** A compiled walkthrough payload, which the viewer decodes. */
  readonly payload: Schema.Json;
  readonly headDistance: number | undefined;
  readonly section: string | undefined;
  readonly onSectionChange: (section: string) => void;
  /** The page's scrolling element, which the viewer tracks to mark the section in view. */
  readonly scrollRoot: HTMLElement;
  /** Loads and saves the reader's review marks; without it, the marks stay in memory. */
  readonly reviewMarks: WalkthroughHost["reviewState"];
  /**
   * Loads a file that the payload references by blob SHA; without it, such a file shows its
   * changed lines only.
   */
  readonly loadFile: WalkthroughHost["loadFile"];
};

/**
 * Renders the sections of a walkthrough payload and their list with the balade viewer's parts,
 * with the reader's review marks from `reviewMarks`, the files that `loadFile` reads, and without
 * the viewer's header or questions. The viewer and its stylesheet load in this chunk, only when the
 * tab opens.
 */
export const WalkthroughViewer = ({
  payload,
  headDistance,
  section,
  onSectionChange,
  scrollRoot,
  reviewMarks,
  loadFile,
}: WalkthroughViewerProps) => {
  const root = useRef(scrollRoot);
  const host: Types.Mutable<WalkthroughHost> = {};
  if (reviewMarks !== undefined) host.reviewState = reviewMarks;
  if (loadFile !== undefined) host.loadFile = loadFile;
  // The task page has the title and the state of the pull request, so the layout leaves the
  // viewer's header out: the sections on the left at the page's width, their list on the right.
  return (
    <Walkthrough.Root
      className="task-balade"
      payload={payload}
      host={host}
      {...(headDistance === undefined ? {} : { headDistance })}
      {...(section === undefined ? {} : { section })}
      onSectionChange={onSectionChange}
      scrollRoot={root}
    >
      <div className="flex flex-row-reverse gap-8">
        <aside className="hidden w-[268px] shrink-0 @min-[768px]:block">
          <div className="sticky top-0 max-h-screen overflow-y-auto py-6 pl-2">
            <Walkthrough.Nav />
          </div>
        </aside>
        <main className="min-w-0 flex-1 py-6 pb-28 @min-[768px]:pb-6">
          <Walkthrough.Sections className="mt-0" />
        </main>
      </div>
      <Walkthrough.SheetNav />
    </Walkthrough.Root>
  );
};
