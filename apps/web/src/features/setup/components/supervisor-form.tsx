import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@usine/api/errors";
import { type EffortMode, withEffort } from "@usine/core/agent/model-catalog";
import { type Ref, useState } from "react";
import {
  type SupervisorDraft,
  SupervisorFields,
  type SupervisorProblem,
  supervisorProblems,
} from "~/components/configuration/supervisor-fields";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { saveSupervisor } from "~/features/setup/queries";
import { supervisorCopy } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { configurationQuery } from "~/lib/configuration/queries";
import { conversationStatusQuery } from "~/lib/conversations/queries";

type SupervisorFormProps = {
  readonly initial: SupervisorDraft;
  /** Who chooses the effort until the member sets one. `explicit` keeps the one of `initial`. */
  readonly initialEffort?: EffortMode;
  /** Called once the saved supervisor has been read again. */
  readonly saved: () => void;
  /** Closes the form without saving, for a supervisor that is already set. */
  readonly cancel?: (() => void) | undefined;
  /** Receives the harness choice's trigger once the read of the model catalog ends. */
  readonly harnessRef?: Ref<HTMLButtonElement> | undefined;
};

/**
 * The supervisor's harness, model, and effort, saved as `settings.supervisor`. A form without a
 * harness isn't sent. A refusal's problems show under their fields, and any other refusal shows
 * its message.
 */
export const SupervisorForm = ({
  initial,
  initialEffort = "explicit",
  saved,
  cancel,
  harnessRef,
}: SupervisorFormProps) => {
  const queryClient = useQueryClient();
  const [edited, setEdited] = useState(initial);
  const [effort, setEffort] = useState(initialEffort);
  const catalog = useQuery(modelCatalogQuery()).data;
  const draft = catalog === undefined ? edited : withEffort(catalog, edited, effort);
  const [unchosen, setUnchosen] = useState(false);
  const save = useMutation({
    mutationFn: () => saveSupervisor(draft),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries(configurationQuery()),
        queryClient.invalidateQueries(conversationStatusQuery()),
      ]);
      saved();
    },
  });
  const invalid = isApiError(save.error, "configuration.invalid") ? save.error.data : undefined;
  const refused = supervisorProblems(invalid?.problems ?? []);
  const problems: ReadonlyArray<SupervisorProblem> = unchosen
    ? [{ field: "harness", message: supervisorCopy.chooseHarness }]
    : refused;
  // A refusal that names no supervisor field, such as a stale revision.
  const failure =
    save.error === null || (invalid !== undefined && refused.length === invalid.problems.length)
      ? undefined
      : rejectionMessage(save.error);
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setUnchosen(draft.harness === "");
        if (draft.harness !== "") save.mutate();
      }}
    >
      <SupervisorFields
        value={draft}
        onChange={(next, mode = effort) => {
          setEdited(next);
          setEffort(mode);
          setUnchosen(false);
          if (invalid !== undefined) save.reset();
        }}
        problems={problems}
        disabled={save.isPending}
        layout="row"
        harnessRef={harnessRef}
      />
      {failure !== undefined && <ErrorAlert message={failure} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="outline" disabled={save.isPending}>
          {save.isPending ? supervisorCopy.saving : supervisorCopy.save}
        </Button>
        {cancel !== undefined && (
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={cancel}>
            {supervisorCopy.cancel}
          </Button>
        )}
      </div>
    </form>
  );
};
