import { execFileSync, spawnSync } from "node:child_process";

if (process.env.CI === undefined) {
  const workTree = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (workTree.status === 0 && workTree.stdout.trim() === "true") {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"]);
  }
}
