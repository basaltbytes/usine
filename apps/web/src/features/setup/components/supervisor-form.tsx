import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ConfigurationInvalidRefusal } from "@usine/orchestrator/operator/http";
import { Schema } from "effect";
import { useState } from "react";
import {
  type SupervisorDraft,
  SupervisorFields,
  supervisorProblems,
} from "~/components/configuration/supervisor-fields";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { rejectionMessage } from "~/lib/api";
import { configurationQuery } from "~/lib/configuration/queries";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { saveSupervisor } from "~/features/setup/queries";
import { supervisorCopy } from "~/features/setup/strings";

type SupervisorFormProps = {
  readonly initial: SupervisorDraft;
  /** Called once the saved supervisor has been read again. */
  readonly saved: () => void;
  /** Closes the form without saving, for a supervisor that is already set. */
  readonly cancel?: (() => void) | undefined;
};

/**
 * The supervisor's harness, model, and effort, saved as `settings.supervisor`. A refusal's
 * problems show under their fields, and any other refusal shows its message.
 */
export const SupervisorForm = ({ initial, saved, cancel }: SupervisorFormProps) => {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(initial);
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
  const invalid = Schema.is(ConfigurationInvalidRefusal)(save.error) ? save.error : undefined;
  const problems = supervisorProblems(invalid?.problems ?? []);
  // A refusal that names no supervisor field, such as a stale revision.
  const failure =
    save.error === null || (invalid !== undefined && problems.length === invalid.problems.length)
      ? undefined
      : rejectionMessage(save.error);
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <SupervisorFields
        value={draft}
        onChange={(next) => {
          setDraft(next);
          if (invalid !== undefined) save.reset();
        }}
        problems={problems}
        disabled={save.isPending}
      />
      {failure !== undefined && <ErrorAlert message={failure} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={save.isPending}>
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
