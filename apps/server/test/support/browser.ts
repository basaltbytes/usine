import { Config, Effect, Option } from "effect";
import { chromium } from "playwright";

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
  return yield* Effect.promise(() => browser.newPage());
});
