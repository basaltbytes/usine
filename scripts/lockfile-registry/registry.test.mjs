import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lockedDocuments } from "./registry.mjs";

/** Writes the layout of a pnpm installation: `links` maps a link to the package it opens. */
const installation = (t, links) => {
  const root = mkdtempSync(join(tmpdir(), "usine-lockfile-registry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [link, id] of Object.entries(links)) {
    const [name, version] = id.split("@");
    const folder = join(root, "node_modules", ".pnpm", id, "node_modules", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version }));
    mkdirSync(join(root, link, ".."), { recursive: true });
    symlinkSync(folder, join(root, link));
  }
  return root;
};
const packages = (...ids) =>
  Object.fromEntries(ids.map((id) => [id, { resolution: { integrity: `sha512-${id}` } }]));

test("a range of a workspace package takes the version that pnpm resolved for it", (t) => {
  const root = installation(t, {
    "packages/app/node_modules/tool": "tool@1.0.0",
    "packages/app/node_modules/shared": "shared@1.1.0",
    "node_modules/.pnpm/tool@1.0.0/node_modules/shared": "shared@1.2.0",
  });
  const documents = lockedDocuments({
    root,
    importers: ["packages/app"],
    lockfile: {
      importers: {
        "packages/app": {
          dependencies: { tool: { version: "1.0.0" }, shared: { version: "1.1.0" } },
        },
      },
      packages: packages("tool@1.0.0", "shared@1.1.0", "shared@1.2.0"),
      snapshots: {
        "tool@1.0.0": { dependencies: { shared: "1.2.0" } },
        "shared@1.1.0": {},
        "shared@1.2.0": {},
      },
    },
  });
  const shared = documents.get("shared");
  assert.deepEqual(Object.keys(shared.versions).toSorted(), ["1.1.0", "1.2.0"]);
  assert.equal(shared["dist-tags"].latest, "1.1.0", "npm would take 1.2.0 for ^1.0.0");
  assert.equal(documents.get("tool").versions["1.0.0"].dependencies.shared, "1.2.0");
});

test("an installation that is older than the lockfile stops the packing", (t) => {
  const root = installation(t, { "packages/app/node_modules/tool": "tool@1.0.0" });
  assert.throws(
    () =>
      lockedDocuments({
        root,
        importers: ["packages/app"],
        lockfile: {
          importers: { "packages/app": { dependencies: { tool: { version: "1.1.0" } } } },
          packages: packages("tool@1.1.0"),
          snapshots: { "tool@1.1.0": {} },
        },
      }),
    /resolves tool@1\.1\.0, but .* has 1\.0\.0\. Run pnpm install/u,
  );
});
