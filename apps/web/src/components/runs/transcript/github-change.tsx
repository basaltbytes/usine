import { GithubLogoIcon } from "@phosphor-icons/react";

import type { LabelView } from "@usine/api/board";
import type {
  ToolActionView,
  EffectAppliedView,
  LoopLabelsChangedView,
  ReviewedView,
} from "@usine/api/run";
import { Match } from "effect";
import { Fragment, type ReactNode } from "react";
import { ItemMark } from "~/components/item/mark";
import { LabelBadge } from "~/components/label-badge";
import { effectMoments, effectStateLabel, timestampLabel } from "~/lib/strings";
import type { GitHubChangeRow, LabelChanges } from "~/lib/runs/transcript/document/model";
import { TextTooltip } from "~/components/text-tooltip";

const reviewed = {
  APPROVED: (item) => <>Approved {item}</>,
  CHANGES_REQUESTED: (item) => <>Requested changes on {item}</>,
  COMMENTED: (item) => <>Reviewed {item}</>,
  DISMISSED: (item) => <>Reviewed {item}, since dismissed</>,
} satisfies Record<ReviewedView["state"], (item: ReactNode) => ReactNode>;

type ItemLinkProps = { readonly url: string };

/** Renders the item of a comment or review URL as a mark that links to the comment or review. */
const ItemLink = ({ url }: ItemLinkProps) => {
  const match = /\/(issues|pull)\/(\d+)/u.exec(url);
  return match?.[1] === undefined || match[2] === undefined ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="text-primary underline-offset-4 hover:underline"
    >
      GitHub
    </a>
  ) : (
    <ItemMark
      item={{
        kind: match[1] === "pull" ? "pr" : "issue",
        number: Number(match[2]),
        url,
        state: null,
      }}
    />
  );
};

type ChipsProps = { readonly labels: ReadonlyArray<LabelView> };

const Chips = ({ labels }: ChipsProps) =>
  labels.map((label, index) => (
    <Fragment key={label.name}>
      {index > 0 && " "}
      <LabelBadge name={label.name} label={label} />
    </Fragment>
  ));

type LabelsProps = { readonly change: LabelChanges };

const Labels = ({ change }: LabelsProps) => {
  const removed = change.removed.length > 0;
  return (
    <>
      {removed && (
        <>
          Removed <Chips labels={change.removed} />
        </>
      )}
      {change.added.length > 0 && (
        <>
          {removed ? ", added " : "Added "}
          <Chips labels={change.added} />
        </>
      )}
    </>
  );
};

type LoopLabelsLineProps = {
  readonly change: LoopLabelsChangedView | EffectAppliedView | ToolActionView;
};

/** Renders the labels that usine changed for the loop's `labels`, apart from the agent's changes. */
export const LoopLabelsLine = ({ change }: LoopLabelsLineProps) => {
  if (change._tag === "ToolAction")
    return (
      <p className="text-xs leading-reader wrap-anywhere text-muted-foreground">
        {effectStateLabel(change.state)} · {change.tool} <code>{JSON.stringify(change.args)}</code>
        {change.failure !== null && ` · ${change.failure}`}
      </p>
    );
  if (change._tag === "EffectApplied")
    return (
      <p className="text-xs leading-reader wrap-anywhere text-muted-foreground">
        {effectStateLabel(change.state)} · {change.effect}
        {change.target !== null && ` · ${change.target}`} · {effectMoments[change.moment]}
        {change.failure !== null && ` · ${change.failure}`}
      </p>
    );
  const removed = change.removed.length > 0;
  return (
    <p className="text-xs leading-reader wrap-anywhere text-muted-foreground">
      usine{" "}
      {removed && (
        <>
          removed <Chips labels={change.removed} />
        </>
      )}
      {change.added.length > 0 && (
        <>
          {removed ? ", added " : "added "}
          <Chips labels={change.added} />
        </>
      )}{" "}
      {effectMoments[change.moment]}, as the loop declares
    </p>
  );
};

type GitHubChangeLineProps = { readonly row: GitHubChangeRow };

export const GitHubChangeLine = ({ row }: GitHubChangeLineProps) => (
  <div className="flex min-h-7 min-w-0 items-start gap-2 py-1 text-xs text-muted-foreground">
    <TextTooltip text={`GitHub recorded this at ${timestampLabel(row.at)}`}>
      <GithubLogoIcon aria-hidden="true" className="mt-0.75 size-3.5 shrink-0" />
    </TextTooltip>
    <p className="min-w-0 leading-5 wrap-anywhere">
      {Match.valueTags(row.change, {
        Labels: (change) => <Labels change={change} />,
        Commented: ({ url }) => (
          <>
            Commented on <ItemLink url={url} />
          </>
        ),
        Reviewed: ({ url, state }) => reviewed[state](<ItemLink url={url} />),
      })}
    </p>
  </div>
);
