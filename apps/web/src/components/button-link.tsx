import { createLink } from "@tanstack/react-router";
import type { VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { buttonVariants } from "~/components/ui/button";
import { cn } from "~/lib/utils";

type ButtonAnchorProps = Readonly<ComponentProps<"a"> & VariantProps<typeof buttonVariants>>;

/** Renders an anchor, such as a link to a GitHub page, that looks like the registry `Button`. */
export const ButtonAnchor = ({ variant, size, tone, className, ...props }: ButtonAnchorProps) => (
  <a className={cn(buttonVariants({ variant, size, tone }), className)} {...props} />
);

/** Renders a router link that looks like the registry `Button` and keeps the link role. */
export const ButtonLink = createLink(ButtonAnchor);
