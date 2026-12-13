import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { workingFiles } from "./working-files.mjs";

const baseline = "scripts/ci/effect-suppressions.json";
const expected = JSON.parse(readFileSync(baseline, "utf8"));
const roots = ["packages", "apps", "tooling"];
const sourceFile = /\.[cm]?[jt]sx?$/u;

function suppressions(line) {
  const comment = /^\s*(?:\/\/+|\/\*+|\*)\s*@effect-diagnostics(?:-next-line)?\s+(.+)/u.exec(line);
  if (!comment) return [];
  const [settings] = comment[1].split(/\s+--/u, 1);
  return Array.from(settings.matchAll(/([\w*]+):off\b/gu), (match) => match[1]);
}

const counts = new Map();
for (const file of workingFiles(...roots)) {
  if (!sourceFile.test(file)) continue;
  const source = readFileSync(file, "utf8");
  if (!source.includes("@effect-diagnostics")) continue;
  for (const line of source.split(/\r?\n/u)) {
    for (const name of suppressions(line)) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
}

for (const name of new Set([...Object.keys(expected), ...counts.keys()])) {
  if (counts.get(name) === expected[name]) continue;
  console.error(
    `${baseline}: ${name} has ${counts.get(name) ?? 0} suppressions, expected ${expected[name] ?? 0}.`,
  );
  process.exitCode = 1;
}

const diff = execFileSync(
  "git",
  [
    "diff",
    "--no-color",
    "--unified=0",
    "-G@effect-diagnostics",
    "origin/main...HEAD",
    "--",
    ...roots,
  ],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
);

let file = "";
for (const line of diff.split(/\r?\n/u)) {
  if (line.startsWith("+++ b/")) {
    file = line.slice(6);
    continue;
  }
  if (!sourceFile.test(file) || !line.startsWith("+")) continue;
  const added = line.slice(1).replace(/\*\/\s*$/u, "");
  if (suppressions(added).length === 0 || /:off\s+--\s+\S/u.test(added)) continue;
  console.error(`${file}: Add " -- <reason>" after :off in ${added.trim()}`);
  process.exitCode = 1;
}
