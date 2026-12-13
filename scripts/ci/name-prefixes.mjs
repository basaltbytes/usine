import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { workingFiles } from "./working-files.mjs";

const allowed = JSON.parse(readFileSync("scripts/ci/name-prefixes.json", "utf8"));
const files = workingFiles(":(glob)packages/*/src/**/*.ts", ":(glob)apps/server/src/**/*.ts");
const groups = Map.groupBy(files, (file) => {
  const prefix = posix.basename(file, ".ts").split("-")[0];
  return posix.join(posix.dirname(file), prefix);
});

for (const [folder, group] of groups) {
  if (group.length < 2) continue;
  const names = group.map((file) => posix.basename(file));
  const entry = allowed[folder];
  if (entry?.reason?.trim() && names.every((name) => entry.files.includes(name))) continue;

  console.error(`Move ${names.join(", ")} into ${folder}/ and drop the shared prefix.`);
  process.exitCode = 1;
}
