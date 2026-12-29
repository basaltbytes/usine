import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { repeat } from "./cpu-load.mjs";
import { vitestPackages } from "./test-tags.mjs";
import { workingFiles } from "./working-files.mjs";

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

/** Whether Vitest's default `include` pattern matches `file`. */
export const isTestFile = (file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);

/**
 * Returns the Vitest arguments that select only `files` in the package at `path`. All paths are
 * relative to the repository root.
 *
 * Vitest matches file arguments by substring, so "changed.test.ts" also selects
 * "unchanged.test.ts" unless the latter is explicitly excluded.
 */
export const fileFilters = (path, files) => {
  const selected = files.map((file) => relative(path, file));
  const collisions = workingFiles(path)
    .filter(isTestFile)
    .map((file) => relative(path, file))
    .filter(
      (test) =>
        !selected.includes(test) &&
        selected.some((file) => test.toLowerCase().includes(file.toLowerCase())),
    );
  return [...selected.map((file) => `./${file}`), ...collisions.map((file) => `--exclude=${file}`)];
};

const budgetMs = 15 * 60 * 1000;

export const runBudget = (start, budget = budgetMs) => {
  const deadline = start + budget;
  let previous = start;
  let slowest = 1;
  return (now) => {
    slowest = Math.max(slowest, now - previous);
    previous = now;
    return Math.max(0, Math.floor((deadline - now) / slowest));
  };
};

const planGate = (now, budget) => {
  const remainingRuns = runBudget(now(), budget);
  return (number, idle, loaded) => {
    const remaining = remainingRuns(now());
    const total = Math.min(idle + loaded, Math.max(3, number + remaining));
    // Keep completed idle runs and reserve at least one run under load.
    const nextIdle = Math.min(idle, Math.max(number, Math.ceil(total / 2)));
    return { idle: nextIdle, loaded: Math.max(1, total - nextIdle) };
  };
};

const tenRepeats = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

const wholeGate = { name: "", idle: tenRepeats, loaded: tenRepeats };

// Each share lists its repeats of the whole gate, so no repeat can run in two jobs. The first
// repeats of the three shares are the three that the gate always runs.
const shares = {
  "1/3": { name: " 1/3", idle: [1, 3, 5, 7, 9], loaded: [6, 8, 10] },
  "2/3": { name: " 2/3", idle: [2, 4, 6, 8, 10], loaded: [7, 9] },
  "3/3": { name: " 3/3", idle: [], loaded: [1, 2, 3, 4, 5] },
};

// Plans the whole gate from the runs of this job, then keeps the repeats of the share in that plan.
const planShare = (share, now) => {
  // A share without idle runs can't time them. It leaves them half of the budget.
  const plan = planGate(now, share.idle.length > 0 ? budgetMs : budgetMs / 2);
  let gate = { idle: wholeGate.idle.length, loaded: wholeGate.loaded.length };
  return (number, idle) => {
    const completedIdle = Math.min(number, idle);
    const completedLoaded = number - completedIdle;
    // Idle runs of other jobs count as done here, but this job can't know how long they took.
    const gateNumber = completedLoaded > 0 ? gate.idle + completedLoaded : completedIdle;
    gate = plan(gateNumber, gate.idle, gate.loaded);
    const planned = (repeats, count) => repeats.filter((repeat) => repeat <= count).length;
    return {
      idle: Math.max(completedIdle, planned(share.idle, gate.idle)),
      loaded: Math.max(completedLoaded, planned(share.loaded, gate.loaded)),
    };
  };
};

/** Parses `1/3`, `2/3`, or `3/3`. Without a value, one job runs every repeat. */
export const parseShare = (value) => {
  if (!value) return wholeGate;
  if (!Object.hasOwn(shares, value)) throw new Error(`Invalid share: ${value}`);
  return shares[value];
};

export const repeatGate = async (
  leg,
  run,
  {
    share = wholeGate,
    summary = process.env.GITHUB_STEP_SUMMARY,
    now = () => performance.now(),
  } = {},
) => {
  const planned = share.idle.length + share.loaded.length;
  const { idle, loaded } = await repeat(
    share.idle.length,
    share.loaded.length,
    run,
    planShare(share, now),
  );
  if (idle + loaded < planned) {
    const message = `Flake (${leg}${share.name}) ran ${idle + loaded} of ${planned} times (${idle} idle, ${loaded} under load) to fit the 15-minute budget.`;
    console.log(message);
    if (summary) appendFileSync(summary, `${message}\n`);
  }
};

const gate = async (leg, share) => {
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
      files: changed.filter((file) => file.startsWith(`${pkg.path}/`)),
    }))
    .filter(({ files }) => files.length > 0);
  if (packages.length === 0) {
    console.log(`No changed test files for ${leg}.`);
    return;
  }
  buildDependencies(packages);
  const run = (number) => {
    for (const { path, files } of packages) {
      const result = spawnSync(
        "pnpm",
        ["run", "test", ...fileFilters(path, files), "--tags-filter=timing", "--passWithNoTests"],
        { cwd: path, stdio: "inherit" },
      );
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Timing tests failed in ${path} on run ${number}`);
    }
  };
  await repeatGate(leg, run, { share });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await gate(process.argv[2], parseShare(process.argv[3]));
}
