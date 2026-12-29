// @module-tag timing
import { playwright, PlaywrightBrowserProvider } from "@vitest/browser-playwright";
import { Config, Effect, Option } from "effect";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { createVitest, type Vitest } from "vitest/node";
import type { Page } from "playwright";

/** Returns, once it listens, a promise that settles when a tester has started to handle an event. */
const firstAcknowledgement = async (page: Page, sessionId: string) => {
  const acknowledged = await page.evaluateHandle((channel) => {
    const first = new Promise<void>((resolve) => {
      new BroadcastChannel(channel).addEventListener("message", ({ data }) => {
        if (String(data.event).startsWith("ack:")) resolve();
      });
    });
    return { first };
  }, `vitest:${sessionId}`);
  return () => acknowledged.evaluate(({ first }) => first);
};

/**
 * Runs one browser test file in its own Vitest. Leaves the first WebSocket handshake of the file's
 * page unanswered, and calls `onWaiting` when the page waits for the connection.
 */
const runWithHeldHandshake = async (
  onWaiting: (drop: () => void, page: Page) => void | Promise<void>,
) => {
  let vitest: Vitest;
  let handshakes = 0;
  let acknowledgement: () => Promise<void>;
  const pageOf = (sessionId: string) => {
    const provider = vitest.projects[0]?.browser?.provider;
    if (!(provider instanceof PlaywrightBrowserProvider))
      throw new Error("The nested Vitest has no Playwright provider");
    return provider.getPage(sessionId);
  };

  const chromiumPath = await Effect.runPromise(
    Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH").pipe(Config.option),
  );
  vitest = await createVitest(
    {
      config: false,
      root: fileURLToPath(new URL("../../../", import.meta.url)),
      watch: false,
      reporters: [{}],
      strictTags: false,
      include: ["src/lib/testing/session.browser.test.tsx"],
      browser: {
        enabled: true,
        headless: true,
        screenshotFailures: false,
        provider: playwright(
          Option.match(chromiumPath, {
            onSome: (executablePath) => ({ launchOptions: { executablePath } }),
            onNone: () => ({}),
          }),
        ),
        instances: [{ browser: "chromium" }],
      },
    },
    {
      appType: "mpa",
      cacheDir: "node_modules/.cache/vitest/reconnect",
      plugins: [
        {
          name: "hold-first-tester-handshake",
          configureServer({ httpServer }) {
            const released = new WeakSet<object>();
            httpServer?.prependListener("upgrade", async (request, socket, head) => {
              const url = request.url ?? "";
              const query = new URL(url, "http://localhost").searchParams;
              const type = query.get("type");
              const sessionId = query.get("sessionId");
              if (released.has(request) || sessionId === null) return;
              if (type === "tester" && ++handshakes > 1) return;

              // Vitest and Vite leave a socket alone when they don't know its path.
              request.url = "/held";
              const page = pageOf(sessionId);
              if (type === "tester") {
                await acknowledgement();
                await onWaiting(() => socket.destroy(), page);
                return;
              }
              // The page creates no tester before its own socket opens.
              await page.clock.install();
              acknowledgement = await firstAcknowledgement(page, sessionId);
              request.url = url;
              released.add(request);
              httpServer.emit("upgrade", request, socket, head);
            });
          },
        },
      ],
    },
  );
  onTestFinished(() => vitest.close());
  const { testModules, unhandledErrors } = await vitest.start();
  return { testModules, unhandledErrors, handshakes };
};

// Longer than the client's 60 seconds, so that a regression reports the client's own error.
const timeout = 90_000;

it(
  "runs a file whose first connection drops while the file waits for it",
  { timeout },
  async () => {
    const run = await runWithHeldHandshake((drop) => drop());

    expect(run.unhandledErrors).toEqual([]);
    expect(run.testModules.map((module) => module.state())).toEqual(["passed"]);
    expect(run.handshakes).toBe(2);
  },
);

it("fails a file whose connection stays unanswered for 60 seconds", { timeout }, async () => {
  const run = await runWithHeldHandshake((_drop, page) => page.clock.fastForward(60_000));

  expect(run.unhandledErrors).toMatchObject([
    { cause: { message: "Cannot connect to the server in 60 seconds" } },
  ]);
  expect(run.testModules).toEqual([]);
});
