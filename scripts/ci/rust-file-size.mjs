import { rustModules } from "./rust-modules.mjs";

const limit = 800;
for (const { file, count } of rustModules()) {
  if (count <= limit) continue;
  console.error(
    `${file} has ${count} non-test lines; the limit is ${limit}. Move part of it into another module.`,
  );
  process.exitCode = 1;
}
