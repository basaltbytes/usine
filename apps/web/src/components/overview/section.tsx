import { TextTooltip } from "~/components/text-tooltip";
import { useProjectLinks } from "~/hooks/use-project-links";
import { Link } from "@tanstack/react-router";
import type { RunView } from "@usine/api/run";
import type { ReactNode } from "react";
import { OpeningRow, rowLinkClass } from "~/components/opening-row";
import { TableRow } from "~/components/ui/table";
import { cn } from "~/lib/utils";

type DeskSectionProps = {
  readonly id: string;
  readonly title: string;
  readonly count?: number | undefined;
  /** `needs-you` uses the Needs you tone, as in the sidebar. */
  readonly countTone?: "muted" | "needs-you";
  readonly note?: ReactNode;
  /** Controls at the end of the header, after the note. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
};

export const DeskSection = ({
  id,
  title,
  count,
  countTone = "muted",
  note,
  actions,
  children,
}: DeskSectionProps) => (
  <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
    <header className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {count !== undefined && count > 0 && (
        <span
          className={cn(
            "text-sm tabular-nums",
            countTone === "needs-you" ? "text-needs-you" : "text-muted-foreground",
          )}
        >
          {count}
        </span>
      )}
      {note !== undefined && (
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{note}</span>
      )}
      {actions !== undefined && (
        <div className={cn("self-center", note === undefined && "ml-auto")}>{actions}</div>
      )}
    </header>
    {children}
  </section>
);

type EmptyLineProps = { readonly children: ReactNode };

export const EmptyLine = ({ children }: EmptyLineProps) => (
  <p className="text-sm text-muted-foreground">{children}</p>
);

type RunPageLinkProps = {
  readonly title: string | undefined;
  readonly run: Pick<RunView, "id" | "repository">;
  readonly children: ReactNode;
};

/** Renders a link to the Run page of `run`, which a click on the rest of its `RunRow` follows. */
export const RunPageLink = ({ run, title, children }: RunPageLinkProps) => {
  const projectLinks = useProjectLinks();
  return (
    <TextTooltip text={title} repeats>
      <Link
        {...projectLinks.run(run.repository, run.id)}
        data-row-link
        className={cn("flex min-w-0 flex-col justify-center", rowLinkClass)}
      >
        {children}
      </Link>
    </TextTooltip>
  );
};

type RunRowProps = {
  readonly run: Pick<RunView, "id" | "repository"> | null;
  readonly children: ReactNode;
};

/**
 * Renders a table row that opens the Run page of `run`, as its `RunPageLink` does, on a click outside
 * its links and buttons; if `run` is `null`, the row is not clickable.
 */
export const RunRow = ({ run, children }: RunRowProps) =>
  run === null ? (
    <TableRow variant="static">{children}</TableRow>
  ) : (
    <OpeningRow>{children}</OpeningRow>
  );
