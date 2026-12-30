import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { workingFiles } from "./working-files.mjs";

const allowed = JSON.parse(readFileSync("scripts/ci/exact-versions.json", "utf8"));
const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

function exact(version) {
  return (
    /^(?:workspace|catalog):/u.test(version) ||
    /^(?:npm:(?:@[^/@]+\/)?[^/@]+@)?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(version)
  );
}

function check(file, section, versions) {
  for (const [name, version] of Object.entries(versions ?? {})) {
    if (exact(version) || allowed[file]?.[section]?.[name]?.trim()) continue;
    console.error(
      `${file}: Set ${name} in ${section} to an exact version instead of ${version}, or explain the exception in scripts/ci/exact-versions.json.`,
    );
    process.exitCode = 1;
  }
}

for (const file of workingFiles(":(glob)**/package.json")) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  for (const section of sections) check(file, section, manifest[section]);
}

// The check doesn't read `overrides`: `undici@7` and `undici@8` are ranges on purpose. Each one is
// a security floor for transitive dependencies, not a version that the workspace chose.
const [workspaceFile] = workingFiles("pnpm-workspace.yaml");
const workspace = workspaceFile ? parse(readFileSync(workspaceFile, "utf8")) : {};
check(workspaceFile, "catalog", workspace.catalog);
for (const [name, versions] of Object.entries(workspace.catalogs ?? {})) {
  check(workspaceFile, `catalogs.${name}`, versions);
}
