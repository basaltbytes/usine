import assert from "node:assert/strict";
import { test } from "node:test";
import { runeDependencyPaths } from "./rune-core-dependencies.mjs";

const rune = "git+https://github.com/anomalyco/rune?rev=950ac58#950ac58";

function graph(coreDeps, helperDeps = []) {
  return {
    workspace_members: ["core"],
    packages: [
      { id: "core", name: "usine-rune-core", source: null },
      {
        id: "helper",
        name: "helper",
        source: "registry+https://github.com/rust-lang/crates.io-index",
      },
      { id: "gui", name: "rune", source: rune },
      { id: "patch", name: "wgpu-hal", source: rune },
    ],
    resolve: {
      nodes: [
        { id: "core", deps: coreDeps },
        { id: "helper", deps: helperDeps },
        { id: "gui", deps: [] },
        { id: "patch", deps: [] },
      ],
    },
  };
}

function dependency(pkg, ...kinds) {
  return { pkg, dep_kinds: kinds.map((kind) => ({ kind })) };
}

test("unrelated Rune packages in the workspace are allowed", () => {
  assert.deepEqual(runeDependencyPaths(graph([dependency("helper", null)])), []);
});

test("a direct Rune dependency reports the path from core", () => {
  assert.deepEqual(runeDependencyPaths(graph([dependency("gui", null)])), [
    "usine-rune-core -> rune",
  ]);
});

test("transitive build dependencies include patches and mixed dev and normal edges", () => {
  const metadata = graph(
    [dependency("helper", "build")],
    [dependency("patch", "dev", null), dependency("gui", "build")],
  );
  assert.deepEqual(runeDependencyPaths(metadata), [
    "usine-rune-core -> helper -> wgpu-hal",
    "usine-rune-core -> helper -> rune",
  ]);
});

test("dev-only dependencies are excluded at every depth", () => {
  const metadata = graph(
    [dependency("gui", "dev"), dependency("helper", null)],
    [dependency("patch", "dev")],
  );
  assert.deepEqual(runeDependencyPaths(metadata), []);
});
