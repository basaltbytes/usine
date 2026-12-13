import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const owner = join("packages", "github", "src", "merge.ts");
const writePath = /\/pulls\/\$\{[^}]+\}\/merge\b|\/git\/refs\//u;

for (const file of globSync(["packages/*/src/**/*", "apps/server/src/**/*"], {
  withFileTypes: true,
})) {
  if (!file.isFile()) continue;
  const path = join(file.parentPath, file.name);
  if (path === owner) continue;
  const match = writePath.exec(readFileSync(path, "utf8"));
  if (match) {
    console.error(`${path} uses ${match[0]}. Route merges and branch deletions through ${owner}.`);
    process.exitCode = 1;
  }
}
