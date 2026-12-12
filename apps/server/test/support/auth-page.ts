import { assert } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";

const themeValues = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return [
        "--background",
        "--foreground",
        "--primary",
        "--muted-foreground",
        "--border",
        "--radius-md",
        "--text-sm",
        "--text-xl",
      ].map((key) => style.getPropertyValue(key).trim());
    }),
  );

export const authPageChecks = Effect.fn("Test.authPageChecks")(function* (page: Page) {
  const fs = yield* FileSystem.FileSystem;
  const theme = yield* fs.readFileString(
    fileURLToPath(new URL("../../../web/src/index.css", import.meta.url)),
  );
  const css = theme.replace(/^@import .*$/gmu, "").replaceAll(/@theme( inline)? \{/gu, ":root {");
  yield* Effect.promise(() => page.setContent(`<style>${css}</style>`));
  const light = yield* themeValues(page);
  yield* Effect.promise(() => page.evaluate(() => document.documentElement.classList.add("dark")));
  const dark = yield* themeValues(page);
  assert.notDeepEqual(light, dark);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const url = "https://usine.example/page";
  return Effect.fn("Test.checkAuthPage")(function* (
    response: Response,
    heading: string,
    controls: readonly string[],
  ) {
    const headers = Object.fromEntries(response.headers);
    const html = yield* Effect.promise(() => response.text());
    // Hold the return page open. The sign-in flow tests follow the immediate refresh.
    const body = html.replace(/<meta http-equiv="refresh"[^>]*>/u, "");
    assert.match(
      headers["content-security-policy"] ?? "",
      /^default-src 'none'; style-src 'nonce-[\w-]+';/u,
    );
    yield* Effect.promise(() =>
      page.route("**/*", (route) => {
        if (route.request().url() === url) return route.fulfill({ body, headers });
        errors.push("Unexpected request");
        return route.abort();
      }),
    );
    for (const colorScheme of ["light", "dark"] as const) {
      yield* Effect.promise(() => page.emulateMedia({ colorScheme }));
      for (const width of [360, 1280]) {
        yield* Effect.promise(() => page.setViewportSize({ width, height: 800 }));
        yield* Effect.promise(() => page.goto(url));
        const values = yield* themeValues(page);
        assert.deepEqual(values, colorScheme === "dark" ? dark : light);
        const logo = yield* Effect.promise(() => page.locator("header svg").isVisible());
        const title = yield* Effect.promise(() => page.getByRole("heading").innerText());
        const scripts = yield* Effect.promise(() => page.locator("script").count());
        assert.isTrue(logo);
        assert.include(title, heading);
        assert.equal(scripts, 0);
        const scrollWidth = yield* Effect.promise(() =>
          page.evaluate(() => document.documentElement.scrollWidth),
        );
        assert.equal(scrollWidth, width);
        const count = yield* Effect.promise(() =>
          page.locator('a, button, input:not([type="hidden"])').count(),
        );
        assert.equal(count, controls.length);
        for (const expected of controls) {
          yield* Effect.promise(() => page.keyboard.press("Tab"));
          const focused = page.locator(":focus-visible");
          const visible = yield* Effect.promise(() => focused.isVisible());
          assert.isTrue(visible, expected);
          const control = yield* Effect.promise(() =>
            focused.evaluate((node) =>
              node.getAttribute("name") === "link" ? "link" : node.textContent,
            ),
          );
          assert.equal(control, expected);
        }
        assert.deepEqual(errors, []);
      }
    }
    yield* Effect.promise(() => page.unroute("**/*"));
  });
});
