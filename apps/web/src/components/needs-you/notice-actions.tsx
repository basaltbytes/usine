import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import type { Notice } from "@usine/core/display";
import { ButtonAnchor } from "~/components/button-link";
import { opensInNewTab } from "~/lib/needs-you/strings";

type NoticeActionsProps = {
  readonly notice: Notice;
  readonly variant: "ghost" | "outline";
};

/**
 * The buttons of `notice` that open an address, such as the GitHub page or guide section of a
 * fix, each in a new tab. Renders nothing for a notice without such buttons.
 */
export const NoticeActions = ({ notice, variant }: NoticeActionsProps) =>
  notice.actions.flatMap((action) =>
    action._tag === "Open"
      ? [
          <ButtonAnchor
            key={action.url.href}
            variant={variant}
            href={action.url.href}
            target="_blank"
            rel="noreferrer"
          >
            {action.label}
            <ArrowSquareOutIcon aria-hidden="true" />
            <span className="sr-only">{opensInNewTab}</span>
          </ButtonAnchor>,
        ]
      : [],
  );
