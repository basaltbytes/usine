import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

type ConfigurationHeaderProps = {
  readonly heading: ReactNode;
  readonly actions?: ReactNode;
  /** Keeps the header at the top of the page while its content scrolls. */
  readonly sticky?: boolean;
};

export const ConfigurationHeader = ({
  heading,
  actions,
  sticky = false,
}: ConfigurationHeaderProps) => (
  <div
    data-sticky={sticky ? "" : undefined}
    className={cn(
      "flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3",
      // The negative margins cover the page's padding, so content scrolls under an opaque band.
      sticky &&
        "sticky top-0 z-20 -mx-4 -mt-5 -mb-3 items-center bg-background px-4 py-3 md:-mx-5 md:px-5",
    )}
  >
    {heading}
    {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </div>
);
