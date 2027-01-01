import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { startLockfileRegistry } from "./registry.mjs";

const TOOL_MODULES = "node_modules/.pnpm/tool@1.0.0/node_modules";
const integrity = (id) => `sha512-${Buffer.from(id.padEnd(64)).toString("base64")}`;

/**
 * Writes a workspace that pnpm installed. Its package `app` depends on `tool`, and on another
 * version of `shared` than `tool` does. `links` maps each link to the folder in pnpm's store that it
 * opens, and `change` edits the links and the lockfile first.
 */
const workspace = (t, change = () => {}) => {
  const root = mkdtempSync(join(tmpdir(), "usine-lockfile-registry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const links = {
    "packages/app/node_modules/tool": "tool@1.0.0",
    "packages/app/node_modules/shared": "shared@1.1.0",
    [`${TOOL_MODULES}/shared`]: "shared@1.2.0",
  };
  const lockfile = {
    importers: {
      "packages/app": {
        dependencies: { tool: { version: "1.0.0" }, shared: { version: "1.1.0" } },
      },
    },
    packages: Object.fromEntries(
      ["tool@1.0.0", "shared@1.1.0", "shared@1.2.0"].map((id) => [
        id,
        { resolution: { integrity: integrity(id) } },
      ]),
    ),
    snapshots: {
      "tool@1.0.0": { dependencies: { shared: "1.2.0" } },
      "shared@1.1.0": {},
      "shared@1.2.0": {},
    },
  };
  change({ links, lockfile });
  for (const [link, id] of Object.entries(links)) {
    const [name, version] = id.split(/[@_]/u);
    const folder = join(root, "node_modules", ".pnpm", id, "node_modules", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version }));
    mkdirSync(join(root, link, ".."), { recursive: true });
    symlinkSync(folder, join(root, link));
  }
  writeFileSync(join(root, "pnpm-lock.yaml"), stringify(lockfile));
  return root;
};

const start = async (t, root) => {
  const registry = await startLockfileRegistry({
    root,
    members: [{ path: join(root, "packages", "app") }],
  });
  t.after(registry.close);
  return registry;
};

/** Adds the package `addon`, which has `shared` as a peer, in one snapshot for each peer version. */
const addAddon = ({ links, lockfile }, ...peers) => {
  lockfile.packages["addon@1.0.0"] = {
    resolution: { integrity: integrity("addon@1.0.0") },
    peerDependencies: { shared: "^1.0.0" },
  };
  for (const peer of peers) {
    links[`node_modules/.pnpm/addon@1.0.0_shared@${peer}/node_modules/shared`] = `shared@${peer}`;
    lockfile.snapshots[`addon@1.0.0(shared@${peer})`] = { dependencies: { shared: peer } };
  }
  links["packages/app/node_modules/addon"] = `addon@1.0.0_shared@${peers[0]}`;
  lockfile.importers["packages/app"].dependencies.addon = {
    version: `1.0.0(shared@${peers[0]})`,
  };
};

test("npm resolves the ranges of a packed package to the lockfile's versions, and no other", async (t) => {
  const root = workspace(t, (state) => {
    const { links, lockfile } = state;
    addAddon(state, "1.1.0");
    // npm keeps shared@1.1.0 at the top only when more than the range of `app` needs it.
    lockfile.importers["packages/app"].dependencies.pin = { version: "1.0.0" };
    lockfile.packages["pin@1.0.0"] = { resolution: { integrity: integrity("pin@1.0.0") } };
    lockfile.snapshots["pin@1.0.0"] = { dependencies: { shared: "1.1.0" } };
    links["packages/app/node_modules/pin"] = "pin@1.0.0";
    links["node_modules/.pnpm/pin@1.0.0/node_modules/shared"] = "shared@1.1.0";
  });
  const { environment } = await start(t, root);
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ dependencies: { tool: "^1.0.0", shared: "^1.0.0", pin: "^1.0.0" } }),
  );
  const install = (...specs) =>
    spawnSync("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund", ...specs], {
      cwd: project,
      encoding: "utf8",
      env: environment,
    });

  const resolved = (...specs) => {
    const installed = install(...specs);
    assert.equal(installed.status, 0, installed.stderr);
    const { packages } = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    delete packages[""];
    return packages;
  };
  const locked = (name, version, fields) => ({
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
    integrity: integrity(`${name}@${version}`),
    ...fields,
  });
  const expected = {
    "node_modules/pin": locked("pin", "1.0.0", { dependencies: { shared: "1.1.0" } }),
    "node_modules/shared": locked("shared", "1.1.0"),
    "node_modules/tool": locked("tool", "1.0.0", { dependencies: { shared: "1.2.0" } }),
    "node_modules/tool/node_modules/shared": locked("shared", "1.2.0"),
  };
  assert.deepEqual(resolved(), expected);
  // The peer of `addon` selects a version of `shared` too, so it comes after the ranges.
  assert.deepEqual(resolved("addon@^1.0.0"), {
    ...expected,
    "node_modules/addon": locked("addon", "1.0.0", { peerDependencies: { shared: "1.1.0" } }),
  });

  assert.match(install("shared@1.3.0").stderr, /ETARGET/u);
  assert.match(install("app").stderr, /E404[^]*pnpm-lock\.yaml resolves no app/u);
});

test("npm installs a published tarball, and gets the version of the last one without a spec", async (t) => {
  const root = workspace(t);
  const { environment, publish } = await start(t, root);
  const folder = join(root, "packed");
  const project = join(root, "project");
  for (const created of [folder, project]) mkdirSync(created);
  writeFileSync(join(project, "package.json"), "{}");
  const npm = (cwd, ...args) => {
    const { status, stdout, stderr } = spawnSync("npm", args, {
      cwd,
      encoding: "utf8",
      env: environment,
    });
    assert.equal(status, 0, stderr);
    return stdout;
  };
  for (const version of ["1.0.0", "1.1.0"]) {
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@acme/packed", version }));
    npm(folder, "pack");
    publish(join(folder, `acme-packed-${version}.tgz`));
  }
  npm(project, "install", "--no-audit", "--no-fund", "@acme/packed");
  const installed = join(project, "node_modules", "@acme", "packed", "package.json");
  assert.equal(JSON.parse(readFileSync(installed, "utf8")).version, "1.1.0");
  npm(project, "install", "--no-audit", "--no-fund", "@acme/packed@1.0.0");
  assert.equal(JSON.parse(readFileSync(installed, "utf8")).version, "1.0.0");
});

// npm keeps cached answers by URL, and a later registry can listen on the same port.
test("npm can't reuse the answers of an earlier registry", async (t) => {
  const { environment } = await start(t, workspace(t));
  const response = await fetch(new URL("shared", environment.npm_config_registry));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

const refusals = [
  {
    name: "a direct dependency at an older version, after another package led to the locked one",
    change: ({ links, lockfile }) => {
      lockfile.importers["packages/app"].dependencies.shared.version = "1.2.0";
      links["packages/app/node_modules/shared"] = "shared@1.1.0";
    },
    message: /resolves shared@1\.2\.0, but .* has shared@1\.1\.0\. Run pnpm install/u,
  },
  {
    name: "another package at the locked version",
    change: ({ links }) => {
      links["packages/app/node_modules/tool"] = "other@1.0.0";
    },
    message: /resolves tool@1\.0\.0, but .* has other@1\.0\.0\. Run pnpm install/u,
  },
  {
    name: "a missing dependency",
    change: ({ links }) => {
      delete links[`${TOOL_MODULES}/shared`];
    },
    message: /shared@1\.2\.0 isn't installed at .*\. Run pnpm install/u,
  },
  {
    name: "one version of a package with two resolutions of a peer",
    change: (state) => {
      addAddon(state, "1.1.0", "1.2.0");
      state.lockfile.snapshots["tool@1.0.0"].dependencies.addon = "1.0.0(shared@1.2.0)";
      state.links[`${TOOL_MODULES}/addon`] = "addon@1.0.0_shared@1.2.0";
    },
    message: /resolves shared of addon@1\.0\.0 to both 1\.\d\.0 and 1\.\d\.0/u,
  },
];
for (const { name, change, message } of refusals) {
  test(`the registry doesn't start with ${name}`, async (t) => {
    await assert.rejects(start(t, workspace(t, change)), message);
  });
}
