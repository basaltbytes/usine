import type { Notice } from "@usine/core/display";
import { jsonKey } from "@usine/core/json-key";
import { Option } from "effect";
import { useCallOperation } from "~/hooks/use-call-operation";
import { ActionButton } from "./action-button";

type NoticeActionsProps = {
  readonly notice: Notice;
  readonly variant: "ghost" | "outline";
};

/**
 * The buttons of `notice`, in its order: each opens its address, such as the GitHub page or guide
 * section of a fix, in a new tab, or calls its operation. Renders nothing for a notice without
 * buttons.
 */
export const NoticeActions = ({ notice, variant }: NoticeActionsProps) => {
  const call = useCallOperation();
  return notice.actions.map((action) => (
    <ActionButton
      key={
        action._tag === "Open"
          ? action.url.href
          : jsonKey([action.operation, action.parameters, Option.getOrNull(action.repository)])
      }
      action={action}
      variant={variant}
      call={call}
    />
  ));
};
