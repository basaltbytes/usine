import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fromHtml } from "hast-util-from-html";
import { toString } from "hast-util-to-string";
import { visit } from "unist-util-visit";
import { quickstartRoutes } from "../src/quickstart/routes.ts";

const dist = new URL("../dist/", import.meta.url);
const tree = fromHtml(await readFile(new URL("index.html", dist), "utf8"));

/** Returns the elements of `node` that `matches` accepts. */
const elements = (node, matches) => {
  const found = [];
  visit(node, "element", (element) => {
    if (matches(element)) found.push(element);
  });
  return found;
};

test("every link to a page of the site resolves to a built file", async () => {
  const paths = new Set(
    elements(tree, (element) => element.tagName === "a")
      .map((link) => String(link.properties.href ?? ""))
      .filter((href) => href.startsWith("/"))
      .map((href) => href.split("#")[0]),
  );
  assert.ok(paths.size > 10);
  for (const path of paths) {
    const file = path.endsWith("/") ? `${path}index.html` : path;
    await assert.doesNotReject(access(new URL(`.${file}`, dist)), `${path} is not built`);
  }
});

test("the quickstart step shows the developer agent of each harness route", () => {
  const panels = elements(
    tree,
    (element) =>
      element.tagName === "pre" &&
      quickstartRoutes.some((route) => element.properties.dataPanel === route.harness),
  );
  assert.equal(panels.length, quickstartRoutes.length);
  for (const route of quickstartRoutes) {
    const panel = panels.find((element) => element.properties.dataPanel === route.harness);
    const text = toString(panel);
    assert.match(text, new RegExp(`^harness: ${route.harness}$`, "mu"));
    assert.ok(text.includes(`model: ${route.model}`));
  }
});
