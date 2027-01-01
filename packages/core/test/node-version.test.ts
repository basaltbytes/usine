import { expect, it } from "@effect/vitest";
import { nodeVersionRefusal } from "../src/node-version.ts";

it("refuses a Node.js release older than 22.22 and accepts later minors and majors", () => {
  expect(nodeVersionRefusal("22.12.0")).toBe(
    "usine needs Node.js 22.22 or later; this is 22.12.0.",
  );
  expect(nodeVersionRefusal("20.30.0")).toContain("this is 20.30.0");
  expect(nodeVersionRefusal("22.22.0")).toBeUndefined();
  expect(nodeVersionRefusal("24.1.0")).toBeUndefined();
});
