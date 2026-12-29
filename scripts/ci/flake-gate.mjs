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

const wholeGate = { index: 1, count: 1 };

/** Parses `<index>/<count>`, such as `1/3`. Without a value, one job runs every repeat. */
export const parseShare = (value) => {
  if (!value) return wholeGate;
  const [, index, count] = (/^([1-9]\d*)\/([1-9]\d*)$/u.exec(value) ?? []).map(Number);
  if (!index || index > count) throw new Error(`Invalid share: ${value}`);
  return { index, count };
};

// A share takes every `count`th repeat, from its index: share 2/3 takes 2, 5, 8, and so on.
const shareOf = (repeats, { index, count }) => Math.floor((repeats + count - index) / count);

// The budget covers the repeats of all shares, which use it up at the same time.
export const runBudget = (start, shares = 1) => {
  let previous = start;
  let slowest = 1;
  return (now) => {
    slowest = Math.max(slowest, now - previous);
    previous = now;
    return Math.max(0, Math.floor((budgetMs - shares * (now - start)) / slowest));
  };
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
  const remainingRuns = runBudget(now(), share.count);
  // Every share estimates the total of the whole gate, then takes its part.
  let total = 20;
  const planned = shareOf(total, share);
  const plannedIdle = shareOf(total / 2, share);
  const adjust = (number, idle) => {
    total = Math.min(total, Math.max(3, number * share.count + remainingRuns(now())));
    // Keep completed idle runs and reserve at least one run under load.
    const nextIdle = Math.min(idle, Math.max(number, shareOf(Math.ceil(total / 2), share)));
    return { idle: nextIdle, loaded: Math.max(1, shareOf(total, share) - nextIdle) };
  };
  const { idle, loaded } = await repeat(plannedIdle, planned - plannedIdle, run, adjust);
  if (idle + loaded < planned) {
    const name = share.count === 1 ? leg : `${leg} ${share.index}/${share.count}`;
    const message = `Flake (${name}) ran ${idle + loaded} of ${planned} times (${idle} idle, ${loaded} under load) to fit the 15-minute budget.`;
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
      files: fileFilters(pkg.path, changed),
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
        ["run", "test", ...files, "--tags-filter=timing", "--passWithNoTests"],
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
