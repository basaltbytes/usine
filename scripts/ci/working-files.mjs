import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

// Include untracked source files in local checks and skip ignored build output.
export function workingFiles(...paths) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
    { encoding: "utf8" },
  );
  return files.split("\0").filter((file) => file && existsSync(file));
}
