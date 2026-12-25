// Type-checks a project with the Effect-patched tsc. Every package's `check` script runs it:
//   node ../../scripts/type-check.mjs <tsc arguments>
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import getExePath from "@effect/tsgo/lib/getExePath";

// tsc starts four checkers by default, whatever the number of processors, and each one adds memory.
const checkers = "2";

const result = spawnSync(getExePath(), ["--checkers", checkers, ...process.argv.slice(2)], {
  stdio: "inherit",
});
if (result.error !== undefined) throw result.error;
if (result.signal !== null) console.error(`tsc was killed by ${result.signal}`);
process.exitCode = result.status ?? 128 + constants.signals[result.signal];
