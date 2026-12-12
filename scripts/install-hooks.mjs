import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";

if (process.env.CI === undefined) {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (root.status === 0 && realpathSync(root.stdout.slice(0, -1)) === realpathSync(process.cwd())) {
    execFileSync("git", ["config", "core.hooksPath", ".githooks"]);
  }
}
