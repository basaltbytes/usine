import type { CycleBudgetNeed } from "@usine/api/needs";
import type { PullRequestSize } from "@usine/core/pull-request";
import { growthFactorLabel, latestReviewLabel, lineCount } from "~/lib/needs-you/strings";

type DiffSizeProps = { readonly size: PullRequestSize };

const DiffSize = ({ size }: DiffSizeProps) => (
  <>
    <span className="text-run-succeeded">+{lineCount(size.additions)}</span>{" "}
    <span className="text-destructive">−{lineCount(size.deletions)}</span>
  </>
);

type PullRequestProgressProps = {
  readonly need: Pick<CycleBudgetNeed, "growth" | "latestReviewUrl">;
};

/**
 * Shows the size of the pull request at the first run of the cycle and now, how many times its
 * added lines grew if the server reports a factor, and a link to its newest review. Shows nothing
 * for an item without these facts.
 */
export const PullRequestProgress = ({
  need: { growth, latestReviewUrl },
}: PullRequestProgressProps) =>
  growth === null && latestReviewUrl === null ? null : (
    <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground tabular-nums">
      {growth !== null && (
        <span>
          <DiffSize size={growth.first} /> → <DiffSize size={growth.current} />
        </span>
      )}
      {growth !== null && growth.factor !== null && (
        <span className="font-medium text-foreground">{growthFactorLabel(growth.factor)}</span>
      )}
      {latestReviewUrl !== null && (
        <a
          href={latestReviewUrl}
          target="_blank"
          rel="noreferrer"
          className="rounded-sm text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
        >
          {latestReviewLabel}
        </a>
      )}
    </div>
  );
