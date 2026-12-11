import { useQueryClient } from "@tanstack/react-query";
import type { OperationAction } from "@usine/core/display";
import { type Message, plainText } from "@usine/core/message";
import { Option } from "effect";
import { toast } from "~/components/ui/toast";
import { dropRunNeeds, operationRun } from "~/hooks/runs/actions";
import { operationsApi } from "~/lib/api";
import { refreshReads } from "~/lib/changes";

/** What a click on an `OperationAction` sends: its fields exactly as the block gives them. */
export type OperationCall = Pick<OperationAction, "operation" | "parameters" | "repository">;

/** Calls an operation and resolves with its outcome, or rejects with the refusal. */
export type CallOperation = (call: OperationCall) => Promise<Message>;

/**
 * Returns the function that calls an operation through `POST /api/operations/:operation` and
 * shows the outcome's sentence in a toast. A refusal rejects with an `Error` whose `message` is
 * the plain text of its sentence and which keeps its `code` and `data`. After an outcome, it drops
 * the Needs you entries of the Run that the parameters name, and resolves once the views are read
 * again, without waiting for the change notices of the operation's effects.
 */
export const useCallOperation = (): CallOperation => {
  const queryClient = useQueryClient();
  return async ({ operation, parameters, repository }) => {
    const outcome = await operationsApi((client) =>
      client.callOperation({
        params: { operation },
        payload: { parameters, repository: Option.getOrNull(repository) },
      }),
    );
    toast.add({ type: "success", title: plainText(outcome.message) });
    const runId = operationRun(parameters);
    if (runId !== undefined) dropRunNeeds(queryClient, runId);
    await refreshReads(queryClient);
    return outcome;
  };
};
