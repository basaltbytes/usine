import { useQuery } from "@tanstack/react-query";
import { Link, linkOptions } from "@tanstack/react-router";
import type { ConfigurationEntityKey } from "@usine/config/configuration";
import { formatDistanceToNow } from "date-fns";
import { DateTime } from "effect";
import { latestRevisionQuery } from "~/features/configuration/queries";
import { editorCopy, historyCopy } from "~/features/configuration/strings";
import { TextTooltip } from "~/components/text-tooltip";

type EntityHistoryLinkProps = { readonly entity: ConfigurationEntityKey };

export const EntityHistoryLink = ({ entity }: EntityHistoryLinkProps) => {
  const history = useQuery(latestRevisionQuery(entity));
  const revision = history.data?.revisions[0];
  const search = { kind: entity.kind, identifier: entity.identifier };
  // A project and its loops have their history on the project's History page.
  const project =
    entity.kind === "project"
      ? entity.identifier
      : entity.kind === "loop" && entity.identifier.includes("/")
        ? entity.identifier.split("/")[0]
        : undefined;
  return (
    <Link
      {...(project === undefined
        ? linkOptions({ to: "/configuration/history", search })
        : linkOptions({ to: "/projects/$project/history", params: { project }, search }))}
      aria-label={historyCopy.forEntity(entity.key)}
      className="inline-flex min-h-7 flex-wrap items-center gap-x-1 rounded-sm text-xs text-muted-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
    >
      {revision === undefined ? (
        historyCopy.view
      ) : (
        <>
          {historyCopy.changedBy(revision.actor ?? editorCopy.localOperator)} ·{" "}
          <TextTooltip text={DateTime.formatIso(revision.time)}>
            <time dateTime={DateTime.formatIso(revision.time)}>
              {formatDistanceToNow(DateTime.toDateUtc(revision.time), { addSuffix: true })}
            </time>
          </TextTooltip>
        </>
      )}
      {history.isError && <span>{historyCopy.unavailable}</span>}
    </Link>
  );
};
