import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { repeat } from "./cpu-load.mjs";
import { buildDependencies, legPackages } from "./flake-gate.mjs";

const reportFile = (number) => `.turbo/timing-${number}.json`;

const nightly = async (leg) => {
  const packages = legPackages(leg);
  buildDependencies(packages);
  const filters = packages.map(({ manifest }) => `--filter=${manifest.name}`);
  await repeat(2, 3, (number) => {
    // Force fresh test results without rebuilding dependencies on each run.
    const result = spawnSync(
      "pnpm",
      [
        "turbo",
        "run",
        "test",
        "--only",
        "--force",
        "--continue=always",
        "--concurrency=1",
        ...filters,
        "--",
        "--tags-filter=timing",
        "--reporter=json",
        `--outputFile=${reportFile(number)}`,
      ],
      { stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
  });
};

export const failures = (packages) => {
  const failed = new Map();
  for (let number = 1; number <= 5; number++) {
    for (const { path } of packages) {
      const file = join(path, reportFile(number));
      let report;
      try {
        report = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        console.error(`Cannot read ${file}: ${error.message}`);
        continue;
      }
      for (const suite of report.testResults) {
        if (suite.status === "failed" && suite.message) console.error(suite.name, suite.message);
        for (const test of suite.assertionResults) {
          if (test.status !== "failed") continue;
          const name = `${relative(process.cwd(), suite.name)} › ${test.fullName}`;
          console.error(`Run ${number}: ${name}`, ...test.failureMessages);
          if (!failed.has(name)) failed.set(name, new Set());
          failed.get(name).add(number);
        }
      }
    }
  }
  return failed;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await nightly(process.argv[2]);
