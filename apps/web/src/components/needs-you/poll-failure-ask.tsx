import type { ReactNode } from "react";
import { useState } from "react";
import type { GitHubTokenNeed, PollFailureNeed } from "@usine/orchestrator/operator";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { detailParts } from "~/lib/needs-you/links";
import { needCopy, needDetailsLabel, opensInNewTab } from "~/lib/needs-you/strings";
import { NeedItem } from "./need-item";

type PollFailureAskProps = {
  readonly need: PollFailureNeed | GitHubTokenNeed;
  readonly dismiss?: ReactNode;
};

/**
 * A repository's poll failure, or the GitHub token entry that replaces the polls that fail for the
 * token, with its title and since when. **Details** shows the whole message, with its HTTPS
 * addresses, such as a SAML authorization link, as links that open in a new tab.
 */
export const PollFailureAsk = ({ need, dismiss }: PollFailureAskProps) => {
  const [showDetails, setShowDetails] = useState(false);
  // Neither entry names a harness.
  const copy = needCopy(need, (harness) => harness);
  return (
    <>
      <NeedItem
        copy={copy}
        {...(need._tag === "GitHubTokenNeed" ? { heading: copy.title, since: need.since } : {})}
        dismiss={dismiss}
        menu={
          <DropdownMenuItem onClick={() => setShowDetails(true)}>
            {needDetailsLabel}
          </DropdownMenuItem>
        }
      />
      <Dialog open={showDetails} onOpenChange={setShowDetails}>
        <DialogContent className="max-h-[70dvh] overflow-y-auto wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>
              {detailParts(copy.detail).map((part, index) =>
                part._tag === "Text" ? (
                  // oxlint-disable-next-line react/no-array-index-key -- The parts of one fixed text keep their order.
                  <span key={index}>{part.text}</span>
                ) : (
                  <a
                    // oxlint-disable-next-line react/no-array-index-key -- The parts of one fixed text keep their order.
                    key={index}
                    href={part.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary underline underline-offset-4"
                  >
                    {part.url}
                    <span className="sr-only"> {opensInNewTab}</span>
                  </a>
                ),
              )}
            </DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
};
