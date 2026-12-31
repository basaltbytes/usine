import type { NeedView } from "@usine/api/needs";
import { DotsThreeIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Option } from "effect";
import { ItemHeading } from "~/components/item/heading";
import { SourceItem } from "~/components/item/source";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { cardIdentity, taskCard, type TitledItem, useOverview } from "~/components/item/identity";
import { useNow } from "~/hooks/use-now";
import { agoLabel } from "~/lib/strings";
import {
  messageText,
  needDetailsLabel,
  needOpenRunLabel,
  needActionsLabel,
} from "~/lib/needs-you/strings";
import { needContext } from "~/lib/needs-you/context";
import { TextTooltip } from "~/components/text-tooltip";
import { needRow } from "./row";

type NeedItemProps = {
  /** The need, whose notice and `needRow` give the row's text and times. */
  readonly need: NeedView;
  readonly item?: TitledItem | undefined;
  readonly open?: (() => void) | undefined;
  readonly description?: "truncate" | "wrap";
  readonly actions?: ReactNode;
  readonly dismiss?: ReactNode;
  readonly menu?: ReactNode;
  /** More facts of the need, below the line with its loop and times. */
  readonly facts?: ReactNode;
  readonly error?: string | null;
};

export const NeedItem = ({
  need,
  item,
  open,
  actions,
  dismiss,
  menu,
  facts,
  error,
  description = "truncate",
}: NeedItemProps) => {
  const overview = useOverview();
  const now = useNow(15_000);
  const { repository, runId } = needContext(need);
  const row = needRow(need);
  const copy = { title: need.notice.title, detail: row.detail ?? messageText(need.notice.message) };
  const run = overview?.projects.flatMap(({ runs }) => runs ?? []).find(({ id }) => id === runId);
  const subject =
    item ??
    Option.getOrUndefined(
      Option.map(
        run === undefined ? Option.none() : taskCard(overview, run.itemKey),
        (card) => cardIdentity(card).origin,
      ),
    );
  const at = row.since ?? run?.closedAt ?? run?.openedAt;
  const title = subject?.title ?? row.heading ?? copy.detail;
  const context = [row.loop ?? run?.loop, repository].filter((part) => part != null).join(" · ");
  const lead = context || (title === copy.detail ? null : copy.detail);
  return (
    <li className="min-w-0 px-3 py-1.5 text-sm hover:bg-muted/40">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">
          {subject === undefined && row.source != null ? (
            <TextTooltip text={row.source.label} repeats>
              <p className="truncate rounded-sm font-medium underline-offset-4 *:outline-none has-[a:hover]:underline has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring/70 has-[a:focus-visible]:ring-inset">
                <SourceItem item={row.source} />
              </p>
            </TextTooltip>
          ) : subject === undefined ? (
            <div className="flex min-w-0 items-center gap-1.5">
              {row.icon}
              <TextTooltip text={`${copy.title}: ${copy.detail}`}>
                <p className="truncate font-medium">{title}</p>
              </TextTooltip>
            </div>
          ) : (
            <TextTooltip text={subject.title} repeats>
              <a
                href={subject.url}
                target="_blank"
                rel="noreferrer"
                className="block rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
              >
                <ItemHeading
                  item={Option.some(subject)}
                  title={subject.title}
                  variant="row"
                  linked={false}
                  tooltip={false}
                />
              </a>
            </TextTooltip>
          )}
        </div>
        <div className="flex max-w-1/2 shrink-0 items-center gap-1">
          {actions ??
            (open !== undefined && (
              <Button variant="ghost" onClick={open}>
                {needDetailsLabel}
              </Button>
            ))}
          {(dismiss !== undefined ||
            menu !== undefined ||
            (open !== undefined && actions !== undefined)) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button variant="ghost" size="icon" aria-label={needActionsLabel(title)} />}
              >
                <DotsThreeIcon aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-max max-w-80">
                {open !== undefined && actions !== undefined && (
                  <DropdownMenuItem onClick={open}>{needOpenRunLabel}</DropdownMenuItem>
                )}
                {menu}
                {dismiss}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      <p
        className={
          description === "wrap"
            ? "text-xs text-muted-foreground wrap-anywhere"
            : "truncate text-xs text-muted-foreground"
        }
      >
        {lead !== null && (
          <TextTooltip text={copy.detail} repeats={lead === copy.detail}>
            <span>{lead}</span>
          </TextTooltip>
        )}
        {row.description != null && (
          <>
            {" · "}
            <span>{row.description}</span>
          </>
        )}
        {at !== undefined && (
          <>
            {" · "}
            <TextTooltip text={at}>
              <time dateTime={at} className="font-mono tabular-nums">
                {agoLabel(at, now)}
              </time>
            </TextTooltip>
          </>
        )}
      </p>
      {facts}
      {error !== undefined && error !== null && (
        <p role="alert" className="text-xs text-destructive wrap-anywhere">
          {error}
        </p>
      )}
    </li>
  );
};
