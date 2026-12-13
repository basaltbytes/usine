import type { MouseEvent as ReactMouseEvent } from "react";

/** Activates the primary link for clicks on the rest of a card or row, preserving modifier keys. */
const followRowLink = (event: ReactMouseEvent<HTMLElement>) => {
  const { currentTarget, target } = event;
  if (
    event.defaultPrevented ||
    event.button > 1 ||
    !(target instanceof Element) ||
    !currentTarget.contains(target) ||
    target.closest("a, button, [data-row-action]") !== null
  )
    return;

  const link = currentTarget.querySelector<HTMLAnchorElement>("a[data-row-link]");
  link?.dispatchEvent(new MouseEvent(event.type, event.nativeEvent));
};

export const rowLinkEvents = { onClick: followRowLink, onAuxClick: followRowLink };
