import { GitPullRequestIcon, IssueOpenedIcon } from "@primer/octicons-react";
import type { LabelTarget } from "@usine/core/effect";
import { PluginMark } from "~/components/plugin-mark";
import { TextTooltip } from "~/components/text-tooltip";
import {
  streamPlugin,
  targetItem,
  type FlowLoop,
  type ItemKind,
} from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { itemKindLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";

type ItemKindIconProps = {
  readonly kind: ItemKind;
  /** The accessible name; `null` hides the icon from assistive technology. */
  readonly label: string | null;
  readonly className?: string;
};

/** The GitHub icon of an issue or a pull request, as the Board and Tasks pages show it. */
export const ItemKindIcon = ({ kind, label, className }: ItemKindIconProps) => {
  const Glyph = kind === "pr" ? GitPullRequestIcon : IssueOpenedIcon;
  return label === null ? (
    <Glyph size={12} aria-hidden className={cn("shrink-0", className)} />
  ) : (
    <Glyph size={12} aria-label={label} className={cn("shrink-0", className)} />
  );
};

type StreamMarksProps = Pick<FlowLoop, "stream" | "kind">;

/** The mark of the plugin that has `stream`, then the icon of the kind of item on it, if any. */
export const StreamMarks = ({ stream, kind }: StreamMarksProps) => (
  <>
    <PluginMark plugin={streamPlugin(stream)} />
    {kind !== null && <ItemKindIcon kind={kind} label={null} />}
  </>
);

type RunsOnProps = { readonly loop: FlowLoop; readonly className?: string };

/** The kind of item that a loop runs on, or its stream's name on a stream of anything else. */
export const RunsOn = ({ loop, className }: RunsOnProps) => {
  const { kind, stream } = loop;
  return (
    <TextTooltip text={kind === null ? undefined : flowCopy.runsOn(kind)}>
      <span
        className={cn(
          "flex shrink-0 items-center gap-1 text-xs text-muted-foreground",
          kind === null && "font-mono",
          className,
        )}
      >
        <StreamMarks stream={stream} kind={kind} />
        {kind === null ? stream : itemKindLabel(kind)}
      </span>
    </TextTooltip>
  );
};

type TargetMarkProps = { readonly loop: FlowLoop; readonly target: LabelTarget };

/** The item that a change of `loop` labels: an issue, a pull request, or an issue it opened. */
export const TargetMark = ({ loop, target }: TargetMarkProps) => {
  const kind = targetItem(loop, target);
  return (
    kind !== null && (
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
        <ItemKindIcon kind={kind} label={null} />
        {target === "opened_issue" ? flowCopy.openedIssue : itemKindLabel(kind)}
      </span>
    )
  );
};
