import { type WalkthroughHost, WalkthroughView } from "@balade/viewer";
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
 * Renders a walkthrough payload with the balade viewer, with the reader's review marks from
 * `reviewMarks`, the files that `loadFile` reads, and without questions. The viewer and its stylesheet load in this chunk, only when
 * the tab opens.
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
  return (
    <WalkthroughView
      className="task-balade"
      payload={payload}
      host={host}
      {...(headDistance === undefined ? {} : { headDistance })}
      {...(section === undefined ? {} : { section })}
      onSectionChange={onSectionChange}
      scrollRoot={root}
    />
  );
};
