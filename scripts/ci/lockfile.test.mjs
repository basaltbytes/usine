import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const readYaml = (path) => parse(read(path));
const readJson = (path) => JSON.parse(read(path));

test("the lockfile resolves one @types/node, at the catalog version", () => {
  const { catalog } = readYaml("pnpm-workspace.yaml");
  const { packages } = readYaml("pnpm-lock.yaml");
  assert.deepEqual(
    Object.keys(packages).filter((key) => key.startsWith("@types/node@")),
    [`@types/node@${catalog["@types/node"]}`],
    "packages that don't declare @types/node load the hoisted copy, so a second version can break the build after an incremental install",
  );
});

test("the lockfile resolves one cn, at the version @shadcn/lint pins", () => {
  const lint = readJson("node_modules/@shadcn/lint/package.json");
  const { packages } = readYaml("pnpm-lock.yaml");
  assert.deepEqual(
    Object.keys(packages).filter((key) => key.startsWith("cn@")),
    [`cn@${lint.dependencies.cn}`],
    "@shadcn/lint warns on every run when the linted project resolves a cn older than its bundled copy",
  );
});
