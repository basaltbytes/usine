import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { repeat } from "./cpu-load.mjs";
import { vitestPackages } from "./test-tags.mjs";

export const legPackages = (leg) => {
  if (!["web", "server", "node"].includes(leg)) throw new Error(`Unknown test leg: ${leg}`);
  return vitestPackages().filter(({ path }) => {
    if (path === "apps/web") return leg === "web";
    if (path === "apps/server") return leg === "server";
    return leg === "node";
  });
};

export const buildDependencies = (packages) => {
  // These two packages depend on their own build in their turbo.json test task.
  const filters = packages.map(({ manifest: { name } }) =>
    name === "@usine/server" || name === "create-usine"
      ? `--filter=${name}...`
      : `--filter=${name}^...`,
  );
  execFileSync("pnpm", ["turbo", "run", "build", "--concurrency=1", ...filters], {
    stdio: "inherit",
  });
};

// Vitest matches file arguments by substring, so "changed.test.ts" also selects
// "unchanged.test.ts" unless the latter is explicitly excluded.
const fileFilters = (path, changed) => {
  const files = changed
    .filter((file) => file.startsWith(`${path}/`))
    .map((file) => relative(path, file));
  if (!files.length) return [];
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "*.test.*"], {
    cwd: path,
    encoding: "utf8",
  }).split("\0");
  const collisions = tracked.filter(
    (test) =>
      !files.includes(test) &&
      files.some((file) => test.toLowerCase().includes(file.toLowerCase())),
  );
  return [...files.map((file) => `./${file}`), ...collisions.map((file) => `--exclude=${file}`)];
};

const budgetMs = 15 * 60 * 1000;

export const runBudget = (start) => {
  const deadline = start + budgetMs;
  let previous = start;
  let slowest = 1;
  return (now) => {
    slowest = Math.max(slowest, now - previous);
    previous = now;
    return Math.max(0, Math.floor((deadline - now) / slowest));
  };
};

export const repeatGate = async (
  leg,
  run,
  summary = process.env.GITHUB_STEP_SUMMARY,
  now = () => performance.now(),
) => {
  const remainingRuns = runBudget(now());
  const adjust = (number, idle, loaded) => {
    const remaining = remainingRuns(now());
    const total = Math.min(idle + loaded, Math.max(3, number + remaining));
    // Keep completed idle runs and reserve at least one run under load.
    const nextIdle = Math.min(idle, Math.max(number, Math.ceil(total / 2)));
    return { idle: nextIdle, loaded: Math.max(1, total - nextIdle) };
  };
  const { idle, loaded } = await repeat(10, 10, run, adjust);
  if (idle + loaded < 20) {
    const message = `Flake (${leg}) ran ${idle + loaded} of 20 times (${idle} idle, ${loaded} under load) to fit the 15-minute budget.`;
    console.log(message);
    if (summary) appendFileSync(summary, `${message}\n`);
  }
};

const gate = async (leg) => {
  const changed = execFileSync(
    "git",
    [
      "diff",
      "--numstat",
      "-z",
      "--diff-filter=AM",
      "--ignore-matching-lines=^[[:space:]]*//[[:space:]]*@module-tag[[:space:]]+(timing|git)[[:space:]]*$",
      "origin/main...HEAD",
      "--",
      "*.test.*",
    ],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.replace(/^[^\t]+\t[^\t]+\t/u, ""));
  const packages = legPackages(leg)
    .map((pkg) => ({
      ...pkg,
      files: fileFilters(pkg.path, changed),
    }))
    .filter(({ files }) => files.length > 0);
  if (packages.length === 0) {
    console.log(`No changed test files for ${leg}.`);
    return;
  }
  buildDependencies(packages);
  await repeatGate(leg, (number) => {
    for (const { path, files } of packages) {
      const result = spawnSync(
        "pnpm",
        ["run", "test", ...files, "--tags-filter=timing", "--passWithNoTests"],
        { cwd: path, stdio: "inherit" },
      );
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Timing tests failed in ${path} on run ${number}`);
    }
  });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await gate(process.argv[2]);
