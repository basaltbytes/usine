import { type WalkthroughHost, WalkthroughView } from "@balade/viewer";
import type { Schema } from "effect";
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
};

/**
 * Renders a walkthrough payload with the balade viewer, with the reader's review marks from
 * `reviewMarks` and without questions. The viewer and its stylesheet load in this chunk, only when
 * the tab opens.
 */
export const WalkthroughViewer = ({
  payload,
  headDistance,
  section,
  onSectionChange,
  scrollRoot,
  reviewMarks,
}: WalkthroughViewerProps) => {
  const root = useRef(scrollRoot);
  return (
    <WalkthroughView
      className="task-balade"
      payload={payload}
      {...(reviewMarks === undefined ? {} : { host: { reviewState: reviewMarks } })}
      {...(headDistance === undefined ? {} : { headDistance })}
      {...(section === undefined ? {} : { section })}
      onSectionChange={onSectionChange}
      scrollRoot={root}
    />
  );
};
