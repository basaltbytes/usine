import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { workspacePackages } from "./package-boundaries.mjs";
import { workingFiles } from "./working-files.mjs";

// The root scripts and tooling/oxlint use node:test, which has no Vitest tags.
export const vitestPackages = () =>
  workspacePackages(process.cwd()).filter(({ manifest }) =>
    manifest.scripts?.test?.startsWith("vitest run"),
  );

/** Whether Vitest's default `include` pattern matches `file`. */
export const isTestFile = (file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);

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
    if (name === "effect/process" && !isTestFile(file) && /^\/\/ @stub-spawner$/mu.test(source))
      continue;
    if (timingModule.test(name)) return true;
    if (!name.startsWith(".")) continue;
    const helper = helperPath(helpers, posix.join(posix.dirname(file), name));
    if (helper && usesTiming(helper, readFileSync(helper, "utf8"), helpers, visited)) return true;
  }
  return false;
};

const withoutComments = (source) => source.replace(/\/\/.*|\/\*[\s\S]*?\*\//gu, "");

const gitCommand =
  /(?:\b(?:(?:Command|ChildProcess)\.make|(?:spawn|execFile)(?:Sync)?|run|output)\s*\(|(?<![\w$])\[)\s*["']git["']\s*[,\])]/u;

/** Whether `source` has the module tag `git`, by the pattern that Vitest reads module tags with. */
export const hasGitTag = (source) =>
  [...source.matchAll(/(?:\/\/|\*)\s*@module-tag\s+([\w\-/]+)\b/gu)].some(
    ([, tag]) => tag === "git",
  );

/** Whether a test or a suite in `source` has the tag `git` in its options. */
export const hasGitTagOption = (source) =>
  /\btags\s*:\s*(?:\[[^\]]*)?["'`]git["'`]/u.test(withoutComments(source));

export const missingGitTag = (source) =>
  !hasGitTag(source) && gitCommand.test(withoutComments(source));

export const missingTimingTag = (file, source, helpers = new Set()) =>
  !/^\s*\/\/\s*@module-tag\s+timing\s*$/mu.test(source) &&
  !/\btags\s*:\s*\[[^\]]*["']timing["']/u.test(withoutComments(source)) &&
  (file.includes(".browser.test.") || usesTiming(file, source, helpers, new Set()));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const { path } of vitestPackages()) {
    const files = workingFiles(path);
    const helpers = new Set(
      files.filter((file) => !file.includes("/src/") && /\.[cm]?[jt]sx?$/u.test(file)),
    );
    for (const file of files.filter(isTestFile)) {
      const source = readFileSync(file, "utf8");
      if (missingGitTag(source)) {
        console.error(`${file} needs // @module-tag git`);
        process.exitCode = 1;
      }
      if (hasGitTagOption(source)) {
        console.error(
          `${file} needs // @module-tag git, not a test with the tag git: git-oldest finds files only by that comment`,
        );
        process.exitCode = 1;
      }
      if (missingTimingTag(file, source, helpers)) {
        console.error(`${file} needs // @module-tag timing or a test with { tags: ["timing"] }`);
        process.exitCode = 1;
      }
    }
  }
}
