import { GitPullRequestIcon, IssueOpenedIcon } from "@primer/octicons-react";
import type { ItemKind } from "~/features/configuration/lib/flow/model";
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
