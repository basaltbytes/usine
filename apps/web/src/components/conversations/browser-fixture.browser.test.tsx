// @module-tag timing
import { afterEach, expect, it } from "vitest";

const originalFetch = globalThis.fetch;
// A static import would run before the line above. The import is outside the test because loading
// the whole app can take longer than the test timeout.
const { conversationBrowser } = await import("~/components/conversations/browser-fixture");
const fetchAfterImport = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

it("replaces the global fetch only from the creation of a browser until its close", async () => {
  expect(fetchAfterImport, "after the import").toBe(originalFetch);

  const previousFetch: typeof fetch = () => Promise.resolve(new Response("previous"));
  globalThis.fetch = previousFetch;
  const browser = conversationBrowser();
  try {
    await globalThis.fetch("/api/conversations/status");
    expect(browser.server.requests).toEqual(["GET /api/conversations/status"]);
  } finally {
    browser.close();
  }

  expect(globalThis.fetch, "after close").toBe(previousFetch);
  const response = await globalThis.fetch("/api/conversations/status");
  await expect(response.text()).resolves.toBe("previous");
  expect(browser.server.requests).toHaveLength(1);
});
