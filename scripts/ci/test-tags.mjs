import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { workspacePackages } from "./package-boundaries.mjs";

// The root scripts and tooling/oxlint use node:test, which has no Vitest tags.
export const vitestPackages = () =>
  workspacePackages(process.cwd()).filter(({ manifest }) =>
    manifest.scripts?.test?.startsWith("vitest run"),
  );

const timingImport =
  /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](?:(?:node:)?(?:child_process|net|https?|http2)|effect\/process|playwright)["']/u;

export const missingTimingTag = (file, source) =>
  (file.includes(".browser.test.") ||
    timingImport.test(source) ||
    /\b(?:NodeHttpServer|NodeChildProcessSpawner)\b/u.test(source)) &&
  !/^\s*\/\/\s*@module-tag\s+timing\s*$/mu.test(source) &&
  !/\btags\s*:\s*\[[^\]]*["']timing["']/u.test(source.replace(/\/\/.*|\/\*[\s\S]*?\*\//gu, ""));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = vitestPackages().map(({ path }) => `${path}/*.test.*`);
  const files = execFileSync("git", ["ls-files", "-z", "--", ...paths], { encoding: "utf8" });
  for (const file of files.split("\0").filter(Boolean)) {
    if (missingTimingTag(file, readFileSync(file, "utf8"))) {
      console.error(`${file} needs // @module-tag timing or a test with { tags: ["timing"] }`);
      process.exitCode = 1;
    }
  }
}
