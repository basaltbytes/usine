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

const planWholeGate = (now) => {
  const remainingRuns = runBudget(now());
  return (number, idle, loaded) => {
    const remaining = remainingRuns(now());
    const total = Math.min(idle + loaded, Math.max(3, number + remaining));
    // Keep completed idle runs and reserve at least one run under load.
    const nextIdle = Math.min(idle, Math.max(number, Math.ceil(total / 2)));
    return { idle: nextIdle, loaded: Math.max(1, total - nextIdle) };
  };
};

const noRuns = { runs: 0, elapsed: 0, slowest: 1 };

const addRun = ({ runs, elapsed, slowest }, duration) => ({
  runs: runs + 1,
  elapsed: elapsed + duration,
  slowest: Math.max(slowest, duration),
});

// Counts the completed runs and those that still fit if each takes as long as the slowest.
const fittingRuns = ({ runs, elapsed, slowest }, budget) =>
  runs + Math.max(0, Math.floor((budget - elapsed) / slowest));

const planShare = (divide) => (now) => {
  let previous = now();
  let total = 20;
  const times = { idle: noRuns, loaded: noRuns };
  return (number, idle) => {
    const time = now();
    const load = number <= idle ? "idle" : "loaded";
    times[load] = addRun(times[load], time - previous);
    previous = time;
    // As in the whole gate, the idle runs set how many of them the gate needs.
    if (load === "idle") total = Math.min(total, Math.max(3, fittingRuns(times.idle, budgetMs)));
    const next = divide(times, { idle: Math.ceil(total / 2), loaded: Math.floor(total / 2) });
    return {
      idle: Math.max(times.idle.runs, next.idle),
      loaded: Math.max(times.loaded.runs, next.loaded),
    };
  };
};

const firstShareIdle = (gateIdle) => Math.min(4, Math.ceil(gateIdle / 2));

// The runs under load get the half of the budget that the idle runs leave.
const thirdShareLoaded = (times) => Math.min(7, Math.max(1, fittingRuns(times, budgetMs / 2)));

const wholeGate = { name: "", idle: 10, loaded: 10, plan: planWholeGate };

// The jobs can't see each other's runs. Shares 1 and 2 divide the idle runs, and share 3 runs only
// under load. Share 1 adds the runs under load that the whole gate fits and share 3 doesn't take.
const shares = {
  "1/3": {
    name: " 1/3",
    idle: 4,
    loaded: 3,
    plan: planShare(({ idle, loaded }, gate) => {
      const left = budgetMs - (gate.idle * idle.elapsed) / idle.runs;
      // Until a run under load ends, expect it to take as long as an idle run.
      const times = loaded.runs > 0 ? loaded : idle;
      const gateLoaded = Math.min(gate.loaded, fittingRuns(times, left));
      return { idle: firstShareIdle(gate.idle), loaded: gateLoaded - thirdShareLoaded(times) };
    }),
  },
  "2/3": {
    name: " 2/3",
    idle: 6,
    loaded: 0,
    plan: planShare((_, gate) => ({ idle: gate.idle - firstShareIdle(gate.idle), loaded: 0 })),
  },
  "3/3": {
    name: " 3/3",
    idle: 0,
    loaded: 7,
    plan: planShare(({ loaded }) => ({ idle: 0, loaded: thirdShareLoaded(loaded) })),
  },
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
  const planned = share.idle + share.loaded;
  const { idle, loaded } = await repeat(share.idle, share.loaded, run, share.plan(now));
  // Share 1 can run more often than planned to replace runs of share 3.
  if (idle + loaded !== planned) {
    const message = `Flake (${leg}${share.name}) ran ${idle + loaded} times instead of ${planned} (${idle} idle, ${loaded} under load) to fit the 15-minute budget.`;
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
