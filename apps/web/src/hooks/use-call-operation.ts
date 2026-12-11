import type { OperationAction } from "@usine/core/display";
import { type Message, plainText } from "@usine/core/message";
import { Option } from "effect";
import { toast } from "~/components/ui/toast";
import { operationsApi } from "~/lib/api";

/** What a click on an `OperationAction` sends: its fields exactly as the block gives them. */
export type OperationCall = Pick<OperationAction, "operation" | "parameters" | "repository">;

/** Calls an operation and resolves with its outcome, or rejects with the refusal. */
export type CallOperation = (call: OperationCall) => Promise<Message>;

/**
 * Calls the operation through `POST /api/operations/:operation` and shows the outcome's sentence in
 * a toast. A refusal rejects with an `Error` whose `message` is the plain text of its sentence and
 * which keeps its `code` and `data`. The views refresh through the change notices that the
 * operation's effects emit.
 */
const callOperation: CallOperation = async ({ operation, parameters, repository }) => {
  const outcome = await operationsApi((client) =>
    client.callOperation({
      params: { operation },
      payload: { parameters, repository: Option.getOrNull(repository) },
    }),
  );
  toast.add({ type: "success", title: plainText(outcome.message) });
  return outcome;
};

/** Returns the function that calls an operation. */
export const useCallOperation = (): CallOperation => callOperation;
