import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

type GitHubRestProps = {
  readonly href: string;
  /** What only GitHub has. */
  readonly children: ReactNode;
};

/** Links to the item on GitHub for the part of its thread that usine doesn't show. */
export const GitHubRest = ({ href, children }: GitHubRestProps) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="inline-flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-4"
  >
    {children}
    <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
  </a>
);
