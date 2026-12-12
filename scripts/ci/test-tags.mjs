import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePackages } from "./package-boundaries.mjs";

// The root scripts and tooling/oxlint use node:test, which has no Vitest tags.
export const vitestPackages = () =>
  workspacePackages(process.cwd()).filter(({ manifest }) =>
    manifest.scripts?.test?.startsWith("vitest run"),
  );

const imports = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/gu;
const timingModule =
  /^(?:(?:node:)?(?:child_process|net|https?|http2)|effect\/process|playwright)$/u;

const helperPath = (helpers, path) => {
  if (helpers.has(path)) return path;
  for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cts", ".cjs"]) {
    if (helpers.has(path + ext)) return path + ext;
    if (helpers.has(`${path}/index${ext}`)) return `${path}/index${ext}`;
  }
};

const usesTiming = (file, source, helpers, visited) => {
  if (visited.has(file)) return false;
  visited.add(file);
  if (/\b(?:NodeHttpServer|NodeChildProcessSpawner)\b/u.test(source)) return true;
  for (const [, name] of source.matchAll(imports)) {
    if (
      name === "effect/process" &&
      !file.includes(".test.") &&
      /^\/\/ @stub-spawner$/mu.test(source)
    )
      continue;
    if (timingModule.test(name)) return true;
    if (!name.startsWith(".")) continue;
    const helper = helperPath(helpers, posix.join(posix.dirname(file), name));
    if (helper && usesTiming(helper, readFileSync(helper, "utf8"), helpers, visited)) return true;
  }
  return false;
};

export const missingTimingTag = (file, source, helpers = new Set()) =>
  !/^\s*\/\/\s*@module-tag\s+timing\s*$/mu.test(source) &&
  !/\btags\s*:\s*\[[^\]]*["']timing["']/u.test(source.replace(/\/\/.*|\/\*[\s\S]*?\*\//gu, "")) &&
  (file.includes(".browser.test.") || usesTiming(file, source, helpers, new Set()));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const { path } of vitestPackages()) {
    const files = execFileSync("git", ["ls-files", "-z", "--", path], { encoding: "utf8" }).split(
      "\0",
    );
    const helpers = new Set(
      files.filter((file) => !file.includes("/src/") && /\.[cm]?[jt]sx?$/u.test(file)),
    );
    for (const file of files.filter((name) => name.includes(".test."))) {
      if (missingTimingTag(file, readFileSync(file, "utf8"), helpers)) {
        console.error(`${file} needs // @module-tag timing or a test with { tags: ["timing"] }`);
        process.exitCode = 1;
      }
    }
  }
}
