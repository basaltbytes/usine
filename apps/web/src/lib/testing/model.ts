import { type Locator, page, userEvent } from "vitest/browser";
import { modelSelectCopy } from "~/lib/configuration/strings";

/** Opens the model control `model` and enters `text`, whether the catalog lists it or not. */
export const enterModel = async (model: Locator, text: string) => {
  await model.click();
  await page.getByRole("combobox", { name: modelSelectCopy.search }).fill(text);
  await userEvent.keyboard("{Enter}");
};
