import type { Notice, NoticeSeverity } from "@usine/core/display";
import { Markdown } from "~/components/markdown";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { severityLabel } from "~/lib/display/strings";
import { NoticeActions } from "./notice-actions";
import { severityIcons } from "./severity-icon";

const severityVariant = {
  information: "default",
  warning: "warning",
  error: "destructive",
} as const satisfies Record<NoticeSeverity, "default" | "warning" | "destructive">;

type NoticeBlockProps = {
  readonly notice: Notice;
};

/**
 * Draws a notice from its block alone: the icon and colour of its severity, its title as plain
 * text, its sentence through the Markdown renderer, which shows raw HTML as text, and its buttons.
 */
export const NoticeBlock = ({ notice }: NoticeBlockProps) => {
  const { Icon, color } = severityIcons[notice.severity];
  return (
    <Alert
      variant={severityVariant[notice.severity]}
      role="status"
      data-severity={notice.severity}
      className="wrap-anywhere"
    >
      <Icon aria-hidden="true" weight="fill" className={color} />
      <AlertTitle>
        <span className="sr-only">{severityLabel[notice.severity]}: </span>
        {notice.title}
      </AlertTitle>
      <AlertDescription>
        <Markdown>{notice.message}</Markdown>
      </AlertDescription>
      {notice.actions.length > 0 && (
        <div className="col-start-2 mt-1.5 flex flex-wrap gap-2">
          <NoticeActions notice={notice} variant="outline" />
        </div>
      )}
    </Alert>
  );
};
