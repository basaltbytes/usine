import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { ButtonAnchor } from "~/components/button-link";
import { opensInNewTab } from "~/lib/needs-you/strings";

type FixLinkProps = {
  readonly link: { readonly label: string; readonly url: string };
  readonly variant: "ghost" | "outline";
};

/** A page where the operator fixes what an entry reports, such as a GitHub page, in a new tab. */
export const FixLink = ({ link, variant }: FixLinkProps) => (
  <ButtonAnchor variant={variant} href={link.url} target="_blank" rel="noreferrer">
    {link.label}
    <ArrowSquareOutIcon aria-hidden="true" />
    <span className="sr-only">{opensInNewTab}</span>
  </ButtonAnchor>
);
