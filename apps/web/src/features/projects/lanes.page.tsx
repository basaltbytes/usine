import { useMutation, useQueries } from "@tanstack/react-query";
import type { GitHubLabelName } from "@usine/core/label";
import type { ProjectId } from "@usine/core/project";
import type { ProjectView } from "@usine/orchestrator/operator";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Page, PageHeading } from "~/components/page";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { LaneSourceFields } from "~/features/projects/components/lane-source";
import {
  initialLaneSetup,
  type LaneSetupDraft,
  laneSetupWrite,
  laneSourceLabels,
  suggestedLabels,
} from "~/features/projects/lib/lanes";
import { saveProjectLanes } from "~/features/projects/queries";
import { laneSetupCopy as copy } from "~/features/projects/strings";
import { rejectionMessage } from "~/lib/api";
import { repositoryLabelsQuery } from "~/lib/configuration/queries";
import { projectName } from "~/lib/overview";
import { useCan } from "~/lib/permissions";

type LaneSetupFormProps = {
  readonly project: ProjectId;
  readonly catalogs: ReadonlyArray<ReadonlyArray<GitHubLabelName>>;
  readonly initial: LaneSetupDraft;
  readonly onDone: () => void;
};

const LaneSetupForm = ({ project, catalogs, initial, onDone }: LaneSetupFormProps) => {
  const [draft, setDraft] = useState(initial);
  const write = laneSetupWrite(draft, catalogs);
  const canMaintain = useCan("maintain", project);
  const admin = useCan("admin");
  const save = useMutation({
    mutationFn: () => saveProjectLanes(project, write),
    onSuccess: onDone,
  });
  const blocked = !canMaintain
    ? copy.maintainRequired
    : write.labels.length > 0 && !admin
      ? copy.adminRequired(write.labels.join(", "))
      : null;
  const catalog = [...new Set(catalogs.flat())].sort((left, right) => left.localeCompare(right));
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <ol className="flex flex-col gap-4" aria-label={copy.lanes}>
        {draft.lanes.map((entry, index) => (
          <LaneSourceFields
            key={entry.lane.name}
            entry={entry}
            catalog={catalog}
            onChange={(next) =>
              setDraft({
                ...draft,
                lanes: draft.lanes.map((lane, position) => (position === index ? next : lane)),
              })
            }
          />
        ))}
      </ol>
      {draft.suggested.length > 0 && (
        <section className="flex flex-col gap-2" aria-labelledby="suggested-lanes">
          <h2 id="suggested-lanes" className="text-md font-semibold">
            {copy.suggestedTitle}
          </h2>
          <p className="text-sm text-muted-foreground">{copy.suggestedHelp}</p>
          {draft.suggested.map((suggestion, index) => {
            const renamed = write.renamed.find(({ label }) => label === suggestion.label);
            return (
              <div key={suggestion.label} className="flex flex-col gap-1">
                <Label>
                  <Checkbox
                    checked={suggestion.keep}
                    onCheckedChange={(keep) =>
                      setDraft({
                        ...draft,
                        suggested: draft.suggested.map((entry, position) =>
                          position === index ? { ...entry, keep } : entry,
                        ),
                      })
                    }
                  />
                  {copy.keep(suggestion.label)}
                </Label>
                {renamed !== undefined && (
                  <p className="text-sm text-muted-foreground">
                    {copy.renamed(renamed.label, renamed.name)}
                  </p>
                )}
              </div>
            );
          })}
        </section>
      )}
      {blocked !== null && <p className="text-sm text-muted-foreground">{blocked}</p>}
      {save.error !== null && <ErrorAlert message={rejectionMessage(save.error)} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={save.isPending || blocked !== null}>
          {save.isPending ? copy.saving : copy.save}
        </Button>
        <Button type="button" variant="outline" disabled={save.isPending} onClick={onDone}>
          {copy.skip}
        </Button>
      </div>
    </form>
  );
};

type LaneSetupProps = {
  readonly project: ProjectView & { readonly id: ProjectId };
  /** Opens the project's board, after a save or a skip. */
  readonly onDone: () => void;
};

/**
 * The lane step: maps each lane of the standard map to a GitHub label of the project's
 * repositories, and offers the labels that usine uses as more lanes.
 */
export const LaneSetup = ({ project, onDone }: LaneSetupProps) => {
  const lookups = useQueries({
    queries: project.repositories.map((repository) => ({
      ...repositoryLabelsQuery(repository),
      select: laneSourceLabels,
    })),
  });
  const configured = project.board.lanes.some(({ origin }) => origin === "authored");
  const loaded = lookups.every((lookup) => lookup.isSuccess);
  const catalogs = lookups.map(({ data = [] }) => data);
  return (
    <Page>
      <PageHeading title={copy.title} counts={projectName(project)} />
      {configured ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{copy.configured}</p>
          <Button onClick={onDone}>{copy.openBoard}</Button>
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{copy.description}</p>
          {lookups.map(
            (lookup, index) =>
              lookup.isError && (
                <ErrorAlert
                  key={project.repositories[index]}
                  message={rejectionMessage(lookup.error)}
                />
              ),
          )}
          {loaded ? (
            <LaneSetupForm
              project={project.id}
              catalogs={catalogs}
              initial={initialLaneSetup(catalogs.flat(), suggestedLabels(project.board.lanes))}
              onDone={onDone}
            />
          ) : (
            lookups.some((lookup) => lookup.isPending) && <p role="status">{copy.loading}</p>
          )}
        </>
      )}
    </Page>
  );
};
