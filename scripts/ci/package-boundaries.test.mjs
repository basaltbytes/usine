import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { boundaryProblems, pluginManifestUses, workspacePackages } from "./package-boundaries.mjs";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const changesets = JSON.parse(readFileSync(`${repository}/.changeset/config.json`, "utf8"));

const pkg = (path, manifest) => ({ path, manifest: { name: path, ...manifest } });
const tooling = pkg("tooling/tsconfig", { name: "@usine/tsconfig" });
const api = (dependencies) =>
  pkg("packages/api", { dependencies, peerDependencies: { effect: "catalog:" } });
const problems = (packages, options = {}) =>
  boundaryProblems({
    packages: [tooling, ...packages],
    changesets: { fixed: [["@usine/server", "create-usine"]] },
    ...options,
  });

test("the repository's package manifests keep the public surface", async () => {
  const packages = workspacePackages(repository);
  const pluginUses = await pluginManifestUses(repository, packages);
  assert.deepEqual(boundaryProblems({ packages, changesets, pluginUses }), []);
});

test("ties the github plugin's @usine/github dependency to github in its manifest's uses", async () => {
  const packages = workspacePackages(repository);
  const pluginUses = await pluginManifestUses(repository, packages);
  const path = "packages/plugin-github";
  assert.ok(pluginUses[path]?.includes("github"), "the github plugin lists github in uses");
  const check = (edit, uses) =>
    boundaryProblems({
      packages: packages.map((entry) => (entry.path === path ? edit(entry) : entry)),
      changesets,
      pluginUses: { ...pluginUses, [path]: uses },
    });
  assert.deepEqual(
    check((entry) => entry, pluginUses[path]),
    [],
  );
  const withoutGitHub = ({ manifest, ...entry }) => {
    const { "@usine/github": _removed, ...dependencies } = manifest.dependencies;
    return { ...entry, manifest: { ...manifest, dependencies } };
  };
  assert.deepEqual(check(withoutGitHub, pluginUses[path]), [
    `${path} lists github in uses, but doesn't depend on @usine/github`,
  ]);
  assert.deepEqual(
    check(
      (entry) => entry,
      pluginUses[path].filter((service) => service !== "github"),
    ),
    [`${path} depends on @usine/github, but its manifest doesn't list github in uses`],
  );
});

test("accepts a contract that depends on @usine/core, and a client that names core, api and tooling", () => {
  assert.deepEqual(
    problems([
      api({ "@usine/core": "workspace:*" }),
      pkg("apps/web", {
        dependencies: { "@usine/api": "workspace:*", "@usine/core": "workspace:*", react: "19" },
        devDependencies: { "@usine/tsconfig": "workspace:*" },
      }),
    ]),
    [],
  );
});

test("refuses a contract package that depends on a server package", () => {
  assert.deepEqual(
    problems([api({ "@usine/core": "workspace:*", "@usine/engine": "workspace:*" })]),
    ["packages/api depends on @usine/engine; it may depend only on @usine/core and effect"],
  );
  assert.deepEqual(
    problems([pkg("packages/plugin", { dependencies: { "@usine/github": "workspace:*" } })]),
    ["packages/plugin depends on @usine/github; it may depend only on @usine/core and effect"],
  );
});

test("refuses a client package that names an internal package", () => {
  const web = pkg("apps/web", {
    dependencies: { "@usine/api": "workspace:*", "@usine/orchestrator": "workspace:*" },
  });
  assert.deepEqual(problems([web]), [
    "apps/web names @usine/orchestrator; a client names only @usine/core and @usine/api",
  ]);
  assert.deepEqual(
    problems([pkg("apps/desktop", { devDependencies: { "@usine/server": "workspace:*" } })]),
    ["apps/desktop names @usine/server; a client names only @usine/core and @usine/api"],
  );
});

test("refuses a plugin package that names @usine/api or a server package", () => {
  assert.deepEqual(
    problems(
      [
        pkg("packages/plugin-sentry", {
          dependencies: {
            "@usine/api": "workspace:*",
            "@usine/core": "workspace:*",
            "@usine/github": "workspace:*",
            "@usine/orchestrator": "workspace:*",
          },
          peerDependencies: { "@usine/plugin": "workspace:^" },
        }),
      ],
      { pluginUses: { "packages/plugin-sentry": ["github"] } },
    ),
    [
      "packages/plugin-sentry names @usine/api; a plugin names only @usine/core, @usine/plugin, and the package of each host service it declares",
      "packages/plugin-sentry names @usine/orchestrator; a plugin names only @usine/core, @usine/plugin, and the package of each host service it declares",
    ],
  );
});

test("ties a plugin's @usine/github dependency to github in its manifest's uses", () => {
  const plugin = (dependencies) =>
    pkg("packages/plugin-sentry", {
      dependencies,
      peerDependencies: { "@usine/plugin": "workspace:^" },
    });
  const github = { "@usine/github": "workspace:*" };
  const sentry = (uses) => ({ pluginUses: { "packages/plugin-sentry": uses } });
  assert.deepEqual(problems([plugin(github)], sentry(["github"])), []);
  assert.deepEqual(problems([plugin({})], sentry([])), []);
  assert.deepEqual(problems([plugin(github)], sentry([])), [
    "packages/plugin-sentry depends on @usine/github, but its manifest doesn't list github in uses",
  ]);
  assert.deepEqual(problems([plugin({})], sentry(["github"])), [
    "packages/plugin-sentry lists github in uses, but doesn't depend on @usine/github",
  ]);
});

test("requires a plugin to share the host contract at runtime", () => {
  const path = "packages/plugin-sentry";
  const peerDependencies = { "@usine/plugin": "workspace:^" };
  const pin = { "@usine/plugin": "workspace:*" };
  for (const manifest of [
    {},
    { peerDependencies: pin },
    { peerDependencies, dependencies: pin },
    { peerDependencies, optionalDependencies: pin },
  ])
    assert.deepEqual(problems([pkg(path, manifest)], { pluginUses: { [path]: [] } }), [
      `${path} must declare @usine/plugin only as a workspace:^ peer at runtime`,
    ]);
});

test("refuses a plugin package without a manifest", () => {
  assert.deepEqual(problems([pkg("packages/plugin-sentry", { dependencies: {} })]), [
    "packages/plugin-sentry has no plugin manifest; its root entry exports its plugin as default",
  ]);
});

test("refuses @usine/api in a fixed or linked group of the changeset configuration", () => {
  assert.deepEqual(
    problems([], { changesets: { fixed: [["@usine/server", "create-usine", "@usine/api"]] } }),
    [".changeset/config.json puts @usine/api in a fixed group; its version is the API's own"],
  );
  assert.deepEqual(problems([], { changesets: { linked: [["@usine/api", "@usine/core"]] } }), [
    ".changeset/config.json puts @usine/api in a linked group; its version is the API's own",
  ]);
});
