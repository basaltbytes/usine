import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fromHtml } from "hast-util-from-html";
import { toString } from "hast-util-to-string";
import { visit } from "unist-util-visit";

const tree = fromHtml(
  await readFile(
    new URL("../dist/reference/desktop-plugins/ui/index.html", import.meta.url),
    "utf8",
  ),
);

// Catches a link that opens the section of something else. The link validator accepts it, because
// its target exists.
test("each link to shared properties opens the section of its group", () => {
  const targets = new Map();
  const links = [];
  visit(tree, "element", (node, _, parent) => {
    const { id } = node.properties;
    if (id !== undefined) targets.set(id, [...(targets.get(id) ?? []), parent]);
    if (node.tagName !== "p" || !toString(node).startsWith("Shared properties: ")) return;
    visit(node, "element", (link) => {
      if (link.tagName === "a") links.push({ group: toString(link), href: link.properties.href });
    });
  });
  assert.notEqual(links.length, 0);
  for (const { group, href } of links) {
    const sections = targets.get(href.slice(1)) ?? [];
    assert.deepEqual(
      sections.map((heading) => [heading.tagName, toString(heading)]),
      [["h3", `${group} properties`]],
      href,
    );
  }
});
