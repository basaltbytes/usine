import type { Notice } from "@usine/core/display";
import { jsonKey } from "@usine/core/json-key";
import { Option } from "effect";
import { useCallOperation } from "~/hooks/use-call-operation";
import { ActionButton, type ActionVariant } from "./action-button";

type NoticeActionsProps = {
  readonly notice: Notice;
  readonly variant: ActionVariant;
  /**
   * What the command palette names after each operation button's label, such as the object the
   * notice is about; the buttons register no command when undefined.
   */
  readonly command?: string | undefined;
  /** Draws only the buttons that call an operation, for a layout that shows addresses its own way. */
  readonly operationsOnly?: boolean | undefined;
};

/**
 * The buttons of `notice`, in its order: each opens its address, such as the GitHub page or guide
 * section of a fix, in a new tab, or calls its operation. Renders nothing for a notice without
 * buttons.
 */
export const NoticeActions = ({
  notice,
  variant,
  command,
  operationsOnly = false,
}: NoticeActionsProps) => {
  const call = useCallOperation();
  const actions = operationsOnly
    ? notice.actions.filter((action) => action._tag === "Operation")
    : notice.actions;
  return actions.map((action) => (
    <ActionButton
      key={
        action._tag === "Open"
          ? action.url.href
          : jsonKey([action.operation, action.parameters, Option.getOrNull(action.repository)])
      }
      action={action}
      variant={variant}
      call={call}
      command={command}
    />
  ));
};
