import { CaretRightIcon } from "@phosphor-icons/react";
import type { RunDetailView } from "@usine/api/run";
import type { ApprovalDecision } from "@usine/core/run/approval";
import { Option } from "effect";
import { Fragment, type ReactNode } from "react";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "~/components/ai-elements/code-block";
import { ItemMark } from "~/components/item/mark";
import { Markdown } from "~/components/markdown";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { ReaderLine } from "~/components/runs/transcript/reader-line";
import { ApprovalLine } from "~/components/runs/approval";
import { RunAgainLine } from "~/components/runs/run-again";
import { type EventItem, eventItem, eventItemRef } from "~/lib/runs/item";
import { unknownActor } from "~/lib/runs/strings";
import { cn } from "~/lib/utils";

type PageProps = {
  readonly label: string;
  /** Whether the text fills its container's width, as in a drawer, instead of the reader's column. */
  readonly fill?: boolean;
  readonly children: ReactNode;
};

const Page = ({ label, fill = false, children }: PageProps) => (
  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
    <article
      aria-label={label}
      className={cn(
        "w-full space-y-4",
        fill ? "px-4 py-4" : "mx-auto max-w-[38.5rem] px-4 pt-5 pb-16 sm:px-2",
      )}
    >
      {children}
    </article>
  </div>
);

type TaskDocumentProps = { readonly task: string };

export const TaskDocument = ({ task }: TaskDocumentProps) => (
  <Page label="Prompt">
    <ReaderLine>
      <h2 className="text-lg font-semibold">Prompt</h2>
      <Markdown className="mt-2 text-md wrap-anywhere">{task}</Markdown>
    </ReaderLine>
  </Page>
);

/**
 * Returns the labels of a run's item, each with the account that added it: null for one that the
 * source doesn't name, and undefined if the run has no record of who added its labels.
 */
const labelLines = (
  labels: ReadonlyArray<string>,
  decision: ApprovalDecision | null,
): ReadonlyArray<readonly [label: string, actor: string | null | undefined]> => {
  if (decision === null || decision.labels.length === 0)
    return labels.map((label) => [label, undefined]);
  const actors = new Map(decision.labels.map(({ label, actor }) => [label, actor]));
  return [...new Set([...labels, ...actors.keys()])].map((label) => [
    label,
    actors.get(label) ?? null,
  ]);
};

type TriggerFactsProps = {
  readonly event: EventItem | null;
  readonly decision: ApprovalDecision | null;
};

/** Renders what the event says about its item, and how it decided whether to ask for approval. */
const TriggerFacts = ({ event, decision }: TriggerFactsProps) => {
  const labels = labelLines(event?.labels ?? [], decision);
  if (event === null && decision === null) return null;
  return (
    <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      {event !== null && (
        <>
          <dt className="text-muted-foreground">State</dt>
          <dd>{event.state}</dd>
          {Option.match(event.author, {
            onNone: () => null,
            onSome: (author) => (
              <>
                <dt className="text-muted-foreground">Author</dt>
                <dd>{author}</dd>
              </>
            ),
          })}
        </>
      )}
      {decision !== null && (
        <>
          <dt className="text-muted-foreground">Approval</dt>
          <dd>{decision.required ? "Required" : "Not required"}</dd>
          {decision.condition !== null && (
            <>
              <dt className="text-muted-foreground">Condition</dt>
              <dd className="font-mono text-xs leading-5 wrap-anywhere ligatures-none">
                {decision.condition}
              </dd>
            </>
          )}
          {decision.error !== null && (
            <>
              <dt className="text-muted-foreground">Error</dt>
              <dd className="wrap-anywhere">{decision.error}</dd>
            </>
          )}
        </>
      )}
      {labels.length > 0 && (
        <>
          <dt className="text-muted-foreground">Labels</dt>
          <dd className="grid grid-cols-[fit-content(70%)_minmax(0,1fr)] gap-x-6 wrap-anywhere">
            {labels.map(([label, actor]) => (
              <Fragment key={label}>
                <span className="col-start-1">{label}</span>
                {actor !== undefined && (
                  <span className="text-muted-foreground">{actor ?? unknownActor}</span>
                )}
              </Fragment>
            ))}
          </dd>
        </>
      )}
    </dl>
  );
};

type EventDocumentProps = {
  readonly detail: Pick<RunDetailView, "eventDedupKey" | "eventPayload" | "run">;
  /**
   * Whether the Trigger heading shows and the text keeps the reader's column; pass `false` under
   * a tab that already says it, where the text fills the width.
   */
  readonly titled?: boolean;
};

export const EventDocument = ({ detail, titled = true }: EventDocumentProps) => {
  const item = eventItem(detail.eventPayload);
  const Line = titled ? ReaderLine : "div";
  return (
    <Page label="Trigger" fill={!titled}>
      <Line>
        {titled && <h2 className="text-lg font-semibold">Trigger</h2>}
        {Option.match(item, {
          onNone: () => (
            <div className="mt-2 space-y-3">
              <p className="text-md">
                Opened by {detail.run.loop} on {detail.run.repository}
              </p>
              <TriggerFacts event={null} decision={detail.run.approvalDecision} />
              <RunAgainLine run={detail.run} source="link" className="block text-sm" />
              <ApprovalLine approval={detail.run.approval} className="block text-sm" />
            </div>
          ),
          onSome: (event) => (
            <div className="mt-2 space-y-3">
              <p className="text-md">
                {detail.run.loop} matched <ItemMark item={eventItemRef(event)} /> {event.title}
              </p>
              <TriggerFacts event={event} decision={detail.run.approvalDecision} />
              <RunAgainLine run={detail.run} source="link" className="block text-sm" />
              <ApprovalLine approval={detail.run.approval} className="block text-sm" />
              {Option.match(event.body, {
                onNone: () => null,
                onSome: (body) => (
                  <Markdown className="border-t pt-3 text-md wrap-anywhere">{body}</Markdown>
                ),
              })}
            </div>
          ),
        })}
      </Line>
      <Line>
        <Collapsible>
          <CollapsibleTrigger
            render={
              <Button
                tone="muted"
                variant="ghost"
                size="sm"
                className="-mx-2 data-[panel-open]:[&_svg]:rotate-90"
              />
            }
          >
            <CaretRightIcon aria-hidden="true" />
            Raw details
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 pt-2">
            <p className="font-mono text-xs text-muted-foreground wrap-anywhere">
              {detail.eventDedupKey}
            </p>
            <CodeBlock code={JSON.stringify(detail.eventPayload, null, 2)} language="json">
              <CodeBlockHeader>
                <CodeBlockTitle>Event payload</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton />
                </CodeBlockActions>
              </CodeBlockHeader>
            </CodeBlock>
          </CollapsibleContent>
        </Collapsible>
      </Line>
    </Page>
  );
};
