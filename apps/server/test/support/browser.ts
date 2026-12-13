import { assert } from "@effect/vitest";
import { Config, Effect, Option } from "effect";
import { chromium, type Page } from "playwright";

export const browserPage = Effect.gen(function* () {
  const path = yield* Config.option(Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"));
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() =>
      chromium.launch(
        Option.match(path, {
          onSome: (executablePath) => ({ executablePath }),
          onNone: () => ({}),
        }),
      ),
    ),
    (browser) => Effect.promise(() => browser.close()),
  );
  const context = yield* Effect.promise(() => browser.newContext());
  return yield* Effect.promise(() => context.newPage());
});

export const submitForm = Effect.fn("Test.submitForm")(function* (
  page: Page,
  button: string,
  action: string,
  status: number,
) {
  const [response] = yield* Effect.promise(() =>
    Promise.all([
      page.waitForResponse(action),
      page.getByRole("button", { name: button, exact: true }).click(),
    ]),
  );
  assert.equal(response.request().method(), "POST");
  const error = response.status() >= 400 ? yield* Effect.promise(() => response.text()) : undefined;
  assert.equal(response.status(), status, error);
  return response;
});
