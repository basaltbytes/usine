import type { ReactNode } from "react";
import { TableRow } from "~/components/ui/table";
import { rowLinkEvents } from "~/lib/row-link";

type OpeningRowProps = {
  readonly children: ReactNode;
};

/** Forwards clicks on noninteractive cells to the link marked with `data-row-link`. */
export const OpeningRow = ({ children }: OpeningRowProps) => (
  <TableRow variant="interactive" {...rowLinkEvents}>
    {children}
  </TableRow>
);

/** Classes for the primary link in an `OpeningRow`. */
export const rowLinkClass =
  "rounded-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-ring/70 focus-visible:outline-solid";
