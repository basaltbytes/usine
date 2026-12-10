import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import type { Notice } from "@usine/core/display";
import { ButtonAnchor } from "~/components/button-link";
import { opensInNewTab } from "~/lib/needs-you/strings";

type NoticeActionsProps = {
  readonly notice: Notice;
  readonly variant: "ghost" | "outline";
};

/**
 * The buttons of `notice`, each opening its address, such as the GitHub page or guide section of
 * a fix, in a new tab. Renders nothing for a notice without buttons.
 */
export const NoticeActions = ({ notice, variant }: NoticeActionsProps) =>
  notice.actions.map(({ label, url }) => (
    <ButtonAnchor key={url.href} variant={variant} href={url.href} target="_blank" rel="noreferrer">
      {label}
      <ArrowSquareOutIcon aria-hidden="true" />
      <span className="sr-only">{opensInNewTab}</span>
    </ButtonAnchor>
  ));
