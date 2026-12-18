import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { workingFiles } from "./working-files.mjs";

const limit = 800;
const files = new Set(workingFiles(":(glob)**/*.rs"));
const testFiles = new Set();
const modules = new Map();

function resolveModule(file, name, path) {
  const dir = posix.dirname(file);
  if (path !== undefined) return posix.join(dir, path);
  const stem = posix.basename(file, ".rs");
  const root = ["mod", "lib", "main"].includes(stem) ? dir : posix.join(dir, stem);
  const child = posix.join(root, name);
  return files.has(`${child}.rs`) ? `${child}.rs` : `${child}/mod.rs`;
}

function scan(file) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  let count = lines.length;
  const children = [];
  let testStart;
  let path;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#\[.*\]$/u.test(line)) {
      if (line === "#[cfg(test)]") testStart = i;
      const override = /^#\[path\s*=\s*"([^"]+)"\]$/u.exec(line);
      if (override) path = override[1];
      continue;
    }

    if (testStart !== undefined && /^mod \w+ \{$/u.test(line)) {
      while (i < lines.length && !lines[i].startsWith("}")) i++;
      count -= Math.min(i + 1, lines.length) - testStart;
    }

    const declaration = /^(?:pub(?:\([^)]+\))? )?mod (\w+);/u.exec(line);
    if (declaration) {
      const child = resolveModule(file, declaration[1], path);
      if (files.has(child)) {
        children.push(child);
        if (testStart !== undefined) testFiles.add(child);
      }
    }
    testStart = undefined;
    path = undefined;
  }
  return { count, children };
}

for (const file of files) modules.set(file, scan(file));

// Set iteration also visits descendants added during the walk.
for (const file of testFiles) {
  for (const child of modules.get(file).children) testFiles.add(child);
}

for (const [file, { count }] of modules) {
  if (testFiles.has(file) || count <= limit) continue;
  console.error(
    `${file} has ${count} non-test lines; the limit is ${limit}. Move part of it into another module.`,
  );
  process.exitCode = 1;
}
