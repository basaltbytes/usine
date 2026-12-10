import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import type { AccessProblem } from "@usine/api/github";
import { accessProblemCopy, accessProblemKey } from "~/lib/github-access";
import { Option } from "effect";
import type { ReactNode } from "react";
import { ButtonAnchor } from "~/components/button-link";
import { Button } from "~/components/ui/button";
import { Item, ItemContent, ItemGroup } from "~/components/ui/item";
import { checking as checkingLabel, opensInNewTab, recheck } from "~/features/setup/strings";

type AccessProblemsProps = {
  readonly problems: ReadonlyArray<AccessProblem>;
  /** Whether setup is reading the installation again. */
  readonly checking: boolean;
  readonly onCheck: () => void;
  /** Another action for `problem`, after its link. */
  readonly extra?: (problem: AccessProblem) => ReactNode;
};

/**
 * Lists the GitHub App access problems that setup found, each with its cause, its fix, the link
 * to the GitHub page or guide section of the fix, and the `extra` action, then the action that
 * checks again.
 */
export const AccessProblems = ({ problems, checking, onCheck, extra }: AccessProblemsProps) => (
  <div className="space-y-4">
    {problems.length > 0 && (
      <ItemGroup variant="panel">
        {problems.map((problem) => {
          const { title, detail, link } = accessProblemCopy(problem);
          const fix = Option.getOrUndefined(link);
          return (
            <Item key={accessProblemKey(problem)} variant="row" role="listitem">
              <ItemContent className="min-w-0">
                <p className="font-medium wrap-anywhere">{title}</p>
                <p className="text-muted-foreground wrap-anywhere">{detail}</p>
                <div className="mt-1.5 flex flex-wrap gap-2 empty:hidden">
                  {fix !== undefined && (
                    <ButtonAnchor variant="outline" href={fix.url} target="_blank" rel="noreferrer">
                      {fix.label}
                      <ArrowSquareOutIcon aria-hidden="true" />
                      <span className="sr-only">{opensInNewTab}</span>
                    </ButtonAnchor>
                  )}
                  {extra?.(problem)}
                </div>
              </ItemContent>
            </Item>
          );
        })}
      </ItemGroup>
    )}
    <Button variant="outline" disabled={checking} onClick={onCheck}>
      {checking ? checkingLabel : recheck}
    </Button>
  </div>
);
