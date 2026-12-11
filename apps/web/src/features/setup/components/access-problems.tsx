import type { AccessProblem, AccessProblemEntry } from "@usine/api/github";
import { jsonKey } from "@usine/core/json-key";
import type { ReactNode } from "react";
import { NoticeActions } from "~/components/needs-you/notice-actions";
import { Button } from "~/components/ui/button";
import { Item, ItemContent, ItemGroup } from "~/components/ui/item";
import { checking as checkingLabel, recheck } from "~/features/setup/strings";

type AccessProblemsProps = {
  readonly problems: ReadonlyArray<AccessProblemEntry>;
  /** Whether setup is reading the installation again. */
  readonly checking: boolean;
  readonly onCheck: () => void;
  /** Another action for `problem`, after its link. */
  readonly extra?: (problem: AccessProblem) => ReactNode;
};

/**
 * Lists the GitHub App access problems that setup found, each with the notice that gives its
 * cause, its fix, and the link to the GitHub page or guide section of the fix, and the `extra`
 * action, then the action that checks again.
 */
export const AccessProblems = ({ problems, checking, onCheck, extra }: AccessProblemsProps) => (
  <div className="space-y-4">
    {problems.length > 0 && (
      <ItemGroup variant="panel">
        {problems.map(({ problem, notice }) => (
          <Item key={jsonKey([notice.code, notice.data])} variant="row" role="listitem">
            <ItemContent className="min-w-0">
              <p className="font-medium wrap-anywhere">{notice.title}</p>
              <p className="text-muted-foreground wrap-anywhere">{notice.message}</p>
              <div className="mt-1.5 flex flex-wrap gap-2 empty:hidden">
                <NoticeActions notice={notice} variant="outline" />
                {extra?.(problem)}
              </div>
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
    )}
    <Button variant="outline" disabled={checking} onClick={onCheck}>
      {checking ? checkingLabel : recheck}
    </Button>
  </div>
);
