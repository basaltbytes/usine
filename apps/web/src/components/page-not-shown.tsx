import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import { pageNotShownCopy } from "~/lib/strings";

/** Renders in place of a page that `settings.web_pages: essential` hides, and names the way back. */
export const PageNotShown = () => (
  <Empty>
    <EmptyHeader>
      <EmptyTitle>{pageNotShownCopy.title}</EmptyTitle>
      <EmptyDescription>{pageNotShownCopy.description}</EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      <p>{pageNotShownCopy.action}</p>
      <code className="font-mono text-xs">{pageNotShownCopy.command}</code>
      <code className="font-mono text-xs">{pageNotShownCopy.line}</code>
    </EmptyContent>
  </Empty>
);
