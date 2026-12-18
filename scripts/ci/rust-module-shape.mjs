import { existsSync } from "node:fs";
import { posix } from "node:path";
import { rustModules } from "./rust-modules.mjs";

const limit = 60;
const directories = new Map();
for (const { file } of rustModules()) {
  const parent = posix.dirname(file);
  if (
    ["tests", "benches", "examples"].includes(posix.basename(parent)) &&
    existsSync(posix.join(parent, "..", "Cargo.toml"))
  ) {
    continue;
  }
  const path = file.endsWith("/mod.rs") ? parent : file.slice(0, -3);
  const dir = posix.dirname(path);
  if (!directories.has(dir)) directories.set(dir, new Map());
  directories.get(dir).set(posix.basename(path), posix.relative(dir, file));
}

for (const [dir, modules] of directories) {
  if (modules.size > limit) {
    console.error(`${dir} has ${modules.size} non-test modules; the limit is ${limit}.`);
    process.exitCode = 1;
  }
  const names = Array.from(modules.keys()).filter((name) => name.includes("_"));
  for (const [prefix, family] of Map.groupBy(names, (name) => name.split("_")[0])) {
    if (family.length < (modules.has(prefix) ? 2 : 3)) continue;
    const files = family.map((name) => modules.get(name)).sort();
    const folder = posix.join(dir, prefix);
    console.error(`${dir} has ${files.join(", ")}; move them into ${folder}/ and drop the prefix.`);
    process.exitCode = 1;
  }
}
