import { type CoreMessageData, type CoreOperationName, renderCore } from "@usine/api/messages";
import type { Can } from "@usine/core/can";
import { OperationAction } from "@usine/core/display";
import { plainText } from "@usine/core/message";
import { OperationName } from "@usine/core/plugin";
import { Option, type Schema } from "effect";

type CoreOperationFields<Name extends CoreOperationName> = {
  /** The data from which the catalog entry of the operation builds the button's label. */
  readonly label: CoreMessageData<Name>;
  readonly parameters: Schema.JsonObject;
  readonly can: Can;
  /** Whether the button asks before it calls the operation. */
  readonly confirm: boolean;
};

/** Returns the button of the core's operation `name`, which names no repository. */
export const coreOperationAction = <Name extends CoreOperationName>(
  name: Name,
  { label, parameters, can, confirm }: CoreOperationFields<Name>,
): OperationAction =>
  OperationAction.make({
    label: plainText(renderCore(name, label).message),
    operation: OperationName.make(name),
    parameters,
    repository: Option.none(),
    confirm,
    can,
  });
