import {
  ArrowsSplitIcon,
  CheckCircleIcon,
  HandPalmIcon,
  PlayIcon,
  QuestionIcon,
} from "@phosphor-icons/react";
import type { Moment } from "~/features/configuration/lib/flow/model";
import { cn } from "~/lib/utils";

/** The part of a run that a moment belongs to. */
export type MomentGroup = "start" | "ci" | "outcomes" | "stops";

export const momentGroup = (moment: Moment): MomentGroup => {
  switch (moment.kind) {
    case "start":
      return "start";
    case "green":
    case "green-pr":
      return "ci";
    case "outcome":
      return "outcomes";
    case "question":
    case "blocked":
      return "stops";
  }
};

const icons = {
  start: { glyph: PlayIcon, name: "play" },
  green: { glyph: CheckCircleIcon, name: "check-circle" },
  "green-pr": { glyph: CheckCircleIcon, name: "check-circle" },
  outcome: { glyph: ArrowsSplitIcon, name: "arrows-split" },
  question: { glyph: QuestionIcon, name: "question" },
  blocked: { glyph: HandPalmIcon, name: "hand-palm" },
} as const;

type MomentIconProps = { readonly moment: Moment; readonly className?: string };

/**
 * The icon of a moment's kind: start, CI passes, an outcome the loop declares, a question, or a
 * blocker. The loop node's rows and the loop's panel use the same icons. The row's title is its
 * text, so the icon is hidden from assistive technology.
 */
export const MomentIcon = ({ moment, className }: MomentIconProps) => {
  const { glyph: Glyph, name } = icons[moment.kind];
  return (
    <Glyph
      aria-hidden
      data-icon={name}
      className={cn(
        "size-3.5 shrink-0",
        moment.kind === "outcome" ? "-rotate-90 text-foreground" : "text-muted-foreground",
        className,
      )}
    />
  );
};
