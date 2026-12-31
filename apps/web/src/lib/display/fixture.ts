import {
  type CoreMessageData,
  coreMessage,
  type CoreOperationName,
  renderCore,
} from "@usine/api/messages";
import { allowed, type Can } from "@usine/core/can";
import type { OperationAction } from "@usine/core/display";
import { type Message, plainText } from "@usine/core/message";
import type { Schema } from "effect";
import { coreOperationAction } from "~/lib/display/action";

/**
 * Returns the button of the core's operation `name` with `parameters`, as the server sends it: the
 * label that the catalog builds from `label`, no repository, and `options`' entry and confirmation,
 * allowed and unconfirmed by default.
 */
export const coreAction = <Name extends CoreOperationName>(
  name: Name,
  parameters: Schema.JsonObject,
  label: CoreMessageData<Name>,
  options: { readonly can?: Can; readonly confirm?: boolean } = {},
): OperationAction =>
  coreOperationAction(name, {
    label,
    parameters,
    confirm: options.confirm ?? false,
    can: options.can ?? allowed,
  });

/**
 * Returns the outcome that the operations route answers for the core's operation `name`, with the
 * label that the catalog builds from `label`.
 */
export const completedOutcome = <Name extends CoreOperationName>(
  name: Name,
  label: CoreMessageData<Name>,
): Message =>
  coreMessage("operation.completed", {
    operation: name,
    label: plainText(renderCore(name, label).message),
  });

/** Returns the JSON body of `outcome`, as the operations route answers it. */
export const outcomeBody = (outcome: Message): string => JSON.stringify(outcome);
