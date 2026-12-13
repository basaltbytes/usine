import { expect } from "vitest";
import { userEvent, type Locator } from "vitest/browser";

const openTooltip = () => document.querySelector("[data-slot=tooltip-content][data-open]");

/**
 * Hovers `trigger`, waits past the tooltip's open delay, and returns the tooltip's text. Moves the
 * pointer away and waits for the tooltip to close before it returns.
 */
export const tooltipText = async (trigger: Element | Locator): Promise<string> => {
  await userEvent.hover(trigger);
  await expect.poll(openTooltip, { timeout: 5_000 }).not.toBeNull();
  const text = openTooltip()?.textContent ?? "";
  await userEvent.unhover(trigger);
  await expect.poll(openTooltip, { timeout: 5_000 }).toBeNull();
  return text;
};

/** Tabs back to a focusable trigger after hovering it and reads its keyboard tooltip. */
export const keyboardTooltipText = async (trigger: Locator): Promise<string> => {
  trigger.element().focus();
  await userEvent.tab();
  await userEvent.tab({ shift: true });
  await expect.element(trigger).toHaveFocus();
  await expect.poll(openTooltip, { timeout: 5_000 }).not.toBeNull();
  const text = openTooltip()?.textContent ?? "";
  await userEvent.keyboard("{Escape}");
  await expect.poll(openTooltip, { timeout: 5_000 }).toBeNull();
  return text;
};
