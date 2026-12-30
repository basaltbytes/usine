import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const read = (...path) => readFileSync(join(...path), "utf8");

/** The folders of the packages under `modules`, at any depth. */
const installedFolders = (modules) =>
  !existsSync(modules)
    ? []
    : readdirSync(modules)
        .filter((entry) => !entry.startsWith("."))
        .flatMap((entry) =>
          entry.startsWith("@")
            ? readdirSync(join(modules, entry)).map((name) => join(modules, entry, name))
            : [join(modules, entry)],
        )
        .flatMap((folder) => [folder, ...installedFolders(join(folder, "node_modules"))]);

// npm takes the newest version in each range when nothing tells it what pnpm resolved, so the
// server in the desktop app ran with versions that no test ran against (#2135).
test("the staged server has the versions that pnpm-lock.yaml resolves", (t) => {
  const stage = mkdtempSync(join(tmpdir(), "usine-staged-server-test-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const staged = spawnSync(
    process.execPath,
    [join(repository, "apps/rune/scripts/stage-server.mjs"), "--out-dir", stage],
    { cwd: repository, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(staged.status, 0, staged.stderr);

  const { importers, packages, snapshots } = parse(read(repository, "pnpm-lock.yaml"));
  const different = [];
  const checked = new Set();

  /** Finds the package that Node.js loads as `name` from a file in `folder`. */
  const load = (folder, name) => {
    for (let current = folder; current !== dirname(stage); current = dirname(current)) {
      const candidate = join(current, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
    }
    return undefined;
  };

  const check = (folder, dependencies, { importer, mayMiss = () => false }) => {
    for (const [name, reference] of Object.entries(dependencies)) {
      const found = load(folder, name);
      if (found === undefined) {
        if (!mayMiss(name)) different.push(`${relative(stage, folder)} can't load ${name}`);
        continue;
      }
      if (reference.startsWith("link:")) {
        if (checked.has(found)) continue;
        checked.add(found);
        checkImporter(found, posix.join(importer, reference.slice("link:".length)));
        continue;
      }
      const key = Object.hasOwn(snapshots, reference) ? reference : `${name}@${reference}`;
      const [id] = key.split("(");
      const manifest = JSON.parse(read(found, "package.json"));
      if (`${manifest.name}@${manifest.version}` !== id) {
        different.push(
          `${relative(stage, folder)} loads ${name} ${manifest.version}, and the lockfile has ${id}`,
        );
      }
      if (checked.has(found)) continue;
      checked.add(found);
      const { dependencies: required, optionalDependencies: optional } = snapshots[key];
      const peers = packages[id].peerDependenciesMeta;
      check(
        found,
        { ...required, ...optional },
        {
          // npm leaves out an optional peer, and the staging removes other platforms' packages.
          mayMiss: (child) =>
            Object.hasOwn(optional ?? {}, child) || peers?.[child]?.optional === true,
        },
      );
    }
  };
  const checkImporter = (folder, importer) => {
    const versions = Object.entries(importers[importer].dependencies ?? {});
    check(folder, Object.fromEntries(versions.map(([name, { version }]) => [name, version])), {
      importer,
    });
  };

  const server = join(stage, "node_modules", "@usine", "server");
  checked.add(server);
  checkImporter(server, "apps/server");
  assert.deepEqual(different, []);
  assert.deepEqual(
    installedFolders(join(stage, "node_modules")).filter((folder) => !checked.has(folder)),
    [],
    "the lockfile has no such production dependency",
  );
});
