import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The `scripts/ci/<name>.mjs` checks that need no build and no network.
// `pnpm gate` and the `static` CI job both run this list.
export const staticChecks = [
  "test-tags",
  "github-writes",
  "name-prefixes",
  "download-pins",
  "exact-versions",
  "effect-suppressions",
  "rust-file-size",
  "rune-radii",
  "rune-controls",
  "rust-module-shape",
];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const name of staticChecks) {
    const result = spawnSync(process.execPath, [`scripts/ci/${name}.mjs`], { stdio: "inherit" });
    if (result.status === 0) {
      console.log(`${name} passed`);
      continue;
    }
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    console.error(`${name} failed (${reason})`);
    process.exitCode = 1;
  }
}
