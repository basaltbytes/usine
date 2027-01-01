import { type Locator, page } from "vitest/browser";

/** Opens the effort control `effort` and enters `text`, which the catalog doesn't list. */
export const enterEffort = async (effort: Locator, text: string) => {
  await effort.click();
  await page.getByRole("combobox", { name: "Search or enter an effort" }).fill(text);
  await page.getByRole("option", { name: `Use "${text}"` }).click();
};
