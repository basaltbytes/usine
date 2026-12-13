// Run from the repository root. CI uses --check before installing dependencies.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MUTATION_PACKAGES = ["@usine/config", "@usine/core"];
const directoryOf = (name) => name.replace("@usine/", "packages/");
const sourcePrefix = (name) => `${directoryOf(name)}/src/`;

function annotation(path, line, message) {
  const escape = (text) =>
    text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const file = escape(path).replaceAll(",", "%2C").replaceAll(":", "%3A");
  return `::error file=${file},line=${line}::${escape(message)}`;
}

/** Read the new side of a zero-context diff. A missing line count means one line. */
export function mutationTargets(diff) {
  const targets = new Map();
  const errors = [];
  for (const patch of diff.split(/^diff --git /mu)) {
    const path = /^\+\+\+ b\/([^\t\n]+)/mu.exec(patch)?.[1];
    if (!path?.endsWith(".ts")) continue;
    const name = MUTATION_PACKAGES.find((pkg) => path.startsWith(sourcePrefix(pkg)));
    if (!name) continue;

    let line;
    let opensBlock = false;
    for (const text of patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(text);
      if (hunk) {
        opensBlock = false;
        const [, start, count = "1"] = hunk;
        if (count === "0") continue;
        line = Number(start);
        if (!targets.has(name)) targets.set(name, []);
        targets.get(name).push({ path, start: line, end: line + Number(count) - 1 });
      } else if (line !== undefined && text.startsWith("+")) {
        const source = opensBlock ? `/*${text.slice(1)}` : text;
        opensBlock = text.trimEnd().endsWith("/*");
        const directives = source.matchAll(/\/[/*]\s*Stryker\s+disable\b(.*?)(?:\*\/|$)/gmu);
        for (const [, directive] of directives) {
          if (/:\s*\S/u.test(directive)) continue;
          errors.push(
            annotation(path, line, "Add a reason after the colon in the Stryker disable comment."),
          );
        }
        line++;
      }
    }
  }
  return { targets, errors };
}

async function runStryker(options) {
  const { Stryker } = await import("@stryker-mutator/core");
  const temporary = mkdtempSync(join(tmpdir(), "mutation-"));
  const fileName = join(temporary, "report.json");
  try {
    await new Stryker({
      ...options,
      plugins: [import.meta.resolve("@stryker-mutator/vitest-runner")],
      jsonReporter: { fileName },
      cleanTempDir: "always",
    }).runMutationTest();
    return JSON.parse(readFileSync(fileName, "utf8"));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function changedMutants(report, ranges) {
  return Object.entries(report.files).flatMap(([path, { mutants }]) =>
    mutants.flatMap(({ status, location, mutatorName, replacement }) => {
      const line = location.start.line;
      const changed = ranges.some(
        (range) => path === range.path && line >= range.start && line <= range.end,
      );
      return changed ? [{ path, line, status, mutatorName, replacement }] : [];
    }),
  );
}

export async function checkMutations({ targets, errors }, run = runStryker) {
  if (errors.length || !targets.size)
    return { annotations: errors, exitCode: errors.length ? 1 : 0 };
  const annotations = [];
  const summary = [
    "## Mutation testing",
    "| Package | Total | Killed | Survived | No coverage | Ignored | Minutes |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [name, ranges] of targets) {
    const start = performance.now();
    const directory = directoryOf(name);
    const report = await run({
      mutate: ranges.map(({ path, start, end }) => `${path}:${start}-${end}`),
      testRunner: "vitest",
      vitest: { dir: directory },
      // Config tests import shared SQLite helpers from tooling/test.
      ignorePatterns: ["**", `!${directory}/**`, "!tooling/test/**", "node_modules", "dist"],
      coverageAnalysis: "perTest",
      reporters: ["json"],
    });
    const mutants = changedMutants(report, ranges);
    for (const { path, line, status, mutatorName, replacement } of mutants) {
      if (status !== "Survived" && status !== "NoCoverage") continue;
      const outcome = status === "Survived" ? "survived" : "not covered";
      annotations.push(annotation(path, line, `${mutatorName} ${outcome}: ${replacement}`));
    }
    const count = (status) => mutants.filter((mutant) => mutant.status === status).length;
    const minutes = ((performance.now() - start) / 60000).toFixed(2);
    summary.push(
      `| ${name} | ${mutants.length} | ${count("Killed")} | ${count("Survived")} | ${count("NoCoverage")} | ${count("Ignored")} | ${minutes} |`,
    );
  }
  return { annotations, exitCode: annotations.length ? 1 : 0, summary: summary.join("\n") + "\n" };
}

async function main() {
  const diff = execFileSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "-U0",
      "--no-color",
      "origin/main...HEAD",
      "--",
      ...MUTATION_PACKAGES.map((name) => `:(glob)${sourcePrefix(name)}**/*.ts`),
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const plan = mutationTargets(diff);
  if (process.argv.includes("--check") && !plan.errors.length) {
    appendFileSync(process.env.GITHUB_OUTPUT, `changed=${plan.targets.size > 0}\n`);
    return;
  }
  const { annotations, exitCode, summary } = await checkMutations(plan);
  for (const error of annotations) console.error(error);
  if (summary) {
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.exitCode = exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
