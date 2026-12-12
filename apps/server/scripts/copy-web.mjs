import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await rm(resolve(packageRoot, "dist/web"), { force: true, recursive: true });
await mkdir(resolve(packageRoot, "dist/upgrade"), { recursive: true });
await cp(
  resolve(packageRoot, "src/upgrade/helper.sh"),
  resolve(packageRoot, "dist/upgrade/helper.sh"),
);

await cp(
  resolve(packageRoot, "src/upgrade/launchd.sh"),
  resolve(packageRoot, "dist/upgrade/launchd.sh"),
);
