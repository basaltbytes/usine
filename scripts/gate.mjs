import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { staticChecks } from "./ci/static-checks.mjs";

const logs = "node_modules/.cache/gate";
mkdirSync(logs, { recursive: true });

function run(name, command, ...args) {
  const log = join(logs, `${name}.log`);
  const start = performance.now();
  const fd = openSync(log, "w");
  const result = spawnSync(command, args, { stdio: ["ignore", fd, fd] });
  closeSync(fd);

  if (result.status !== 0) {
    const lines = readFileSync(log, "utf8").split(/\r?\n/u);
    if (lines.at(-1) === "") lines.pop();
    if (lines.length > 0) console.error(lines.slice(-60).join("\n"));
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    console.error(`${name} failed (${reason}). Log: ${log}`);
    process.exit(result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1));
  }
  console.log(`${name} passed in ${((performance.now() - start) / 1000).toFixed(2)}s`);
}

function needsScriptTests() {
  const paths = ["scripts/", "tooling/", "infra/", "apps/docs/", ".github/"];
  const committed = execFileSync("git", [
    "diff",
    "--name-only",
    "origin/main",
    "HEAD",
    "--",
    ...paths,
  ]);
  if (committed.length > 0) return true;
  const local = execFileSync("git", [
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--",
    ...paths,
  ]);
  return local.length > 0;
}

for (const name of ["lint", "format:check", "knip", "check"]) {
  run(name, "pnpm", name);
}

const staticOnly = process.argv.includes("--static");
if (!staticOnly) run("fetch", "git", "fetch", "-q", "origin", "main");

for (const name of staticChecks) {
  run(name, process.execPath, `scripts/ci/${name}.mjs`);
}

if (!staticOnly) {
  run(
    "affected",
    "pnpm",
    "exec",
    "turbo",
    "run",
    "test",
    "--concurrency=1",
    "--filter=[origin/main]",
    "--",
    "--changed",
    "origin/main",
  );
  if (needsScriptTests()) run("test:scripts", "pnpm", "test:scripts");
}
