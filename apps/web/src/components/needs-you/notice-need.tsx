import type { NeedView } from "@usine/api/needs";
import type { ReactNode } from "react";
import { useOpenRun } from "~/hooks/use-open-run";
import { needContext } from "~/lib/needs-you/context";
import { NeedItem } from "./need-item";
import { NoticeActions } from "./notice-actions";

type NoticeNeedProps = {
  readonly need: NeedView;
  readonly dismiss: ReactNode;
  /** Whether the row's heading is the notice's title rather than its sentence. */
  readonly titled?: boolean;
  /** When the condition started, as an ISO 8601 timestamp. */
  readonly since?: string;
  /** A fact from the need's typed fields, shown after its detail. */
  readonly description?: string | null;
};

/**
 * Draws a need from its notice alone: its title and sentence, the buttons that open its fix, and
 * the run it names. Needs attention uses it for every kind without a component of its own.
 */
export const NoticeNeed = ({ need, dismiss, titled, since, description }: NoticeNeedProps) => {
  const openRun = useOpenRun();
  const { runId } = needContext(need);
  return (
    <NeedItem
      need={need}
      {...(titled === true ? { heading: need.notice.title } : {})}
      loop={"loop" in need ? need.loop : undefined}
      dismiss={dismiss}
      open={runId === null ? undefined : () => openRun(runId)}
      actions={
        need.notice.actions.length === 0 ? undefined : (
          <NoticeActions notice={need.notice} variant="ghost" />
        )
      }
      {...(since === undefined ? {} : { since })}
      description={description ?? null}
    />
  );
};
