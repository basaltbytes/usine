// @module-tag timing
import { expect, it } from "vitest";

it("keeps unstubbed API requests on the test server", async () => {
  const response = await fetch("/api/overview");
  expect(response.status).toBe(404);
});
