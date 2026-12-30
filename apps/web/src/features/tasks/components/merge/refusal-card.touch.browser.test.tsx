// @module-tag timing
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { fake, mount, setupTaskPage, taskWithChanges } from "~/features/tasks/task.page.fixture";

declare module "vitest/browser" {
  interface BrowserCommands {
    tap: (selector: string) => Promise<void>;
  }
}

setupTaskPage();

// Catches a card that only hover and focus open, which a mouse press also causes.
it("opens the card on a tap, and keeps it open on the next one", async () => {
  expect(matchMedia("(pointer: coarse)").matches).toBe(true);
  const message = "A check on the head failed.";
  fake.tasks.set("40", taskWithChanges());
  fake.mergeCan = refused(
    Message.make({ code: MessageCode.make("merge.checks_failed"), data: {}, message }),
  );
  await mount(40, 375);
  const button = page.getByRole("button", { name: "Merge", exact: true });
  const card = page.getByRole("dialog", { name: "Merge pull request #42" });
  await expect.element(button).toHaveAttribute("aria-disabled", "true");
  await expect.element(card).not.toBeInTheDocument();
  await commands.tap(button.selector);
  await expect.element(card).toMatchTextContent(message);
  // A press closes a Base UI popover that has been open for longer than 500 ms.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await commands.tap(button.selector);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(card).toBeVisible();
});
