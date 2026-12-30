import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { installedFolders, repository } from "../packed-workspace.mjs";

const read = (...path) => readFileSync(join(...path), "utf8");

// npm takes the newest version in each range when nothing tells it what pnpm resolved, so the
// server in the desktop app ran with versions that no test ran against (#2135). A registry that the
// user or the host configures for one scope has the same effect on the packages of that scope.
test("the staged server has the versions that pnpm-lock.yaml resolves", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "usine-staged-server-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, "stage");
  // npm reads the user's configuration from HOME, and the host's from etc/npmrc in PREFIX. Nothing
  // listens on port 9, so npm fails when it reads either file.
  const home = join(scratch, "home");
  const prefix = join(scratch, "prefix");
  mkdirSync(home);
  mkdirSync(join(prefix, "etc"), { recursive: true });
  const unreachable = (scope) => `${scope}:registry=http://127.0.0.1:9/\nfetch-retries=0\n`;
  writeFileSync(join(home, ".npmrc"), unreachable("@aws-sdk"));
  writeFileSync(join(prefix, "etc", "npmrc"), unreachable("@smithy"));
  const staged = spawnSync(
    process.execPath,
    [join(repository, "apps/rune/scripts/stage-server.mjs"), "--out-dir", stage],
    {
      cwd: repository,
      encoding: "utf8",
      env: { ...process.env, HOME: home, PREFIX: prefix },
      maxBuffer: 64 * 1024 * 1024,
    },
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
