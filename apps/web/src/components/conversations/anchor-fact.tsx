import { LinkSimpleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { AccessScope } from "@usine/core/access";
import type { Anchor } from "@usine/core/conversation";
import { RunId } from "@usine/core/run";
import { PageFact } from "~/components/page";
import { ProjectRunIdLink, RunIdLink } from "~/components/runs/run-id-link";
import { anchorLabel } from "~/lib/conversations/strings";
import { runBriefQuery } from "~/lib/runs/queries";
import { runFact } from "~/lib/runs/strings";

type InstanceRunLinkProps = { readonly run: RunId };

/** Links a run whose project only the run itself names; plain text until it is read. */
const InstanceRunLink = ({ run }: InstanceRunLinkProps) => {
  const { data } = useQuery(runBriefQuery(run));
  return data === undefined ? (
    <span className="font-mono text-xs">{run.slice(0, 8)}</span>
  ) : (
    <RunIdLink repository={data.run.repository} run={run} />
  );
};

type AnchorFactProps = {
  readonly anchor: Pick<Anchor, "kind" | "reference">;
  /** The scope of the conversation, whose project has the anchored run. */
  readonly scope: AccessScope;
};

/** What a conversation is about: a run by its short ID, linked to its page, or another kind's name. */
export const AnchorFact = ({ anchor: { kind, reference }, scope }: AnchorFactProps) => {
  if (kind !== "run")
    return (
      <PageFact icon={LinkSimpleIcon} title={anchorLabel}>
        <span className="font-mono text-xs wrap-anywhere">{kind}</span>
      </PageFact>
    );
  const run = RunId.make(reference);
  return (
    <PageFact icon={LinkSimpleIcon} title={runFact.run}>
      {scope._tag === "Project" ? (
        <ProjectRunIdLink project={scope.project} run={run} />
      ) : (
        <InstanceRunLink run={run} />
      )}
    </PageFact>
  );
};
