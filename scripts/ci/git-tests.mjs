// Runs the tests tagged `git` on the job's version of Git.
//
// Vitest imports every test file that it is given before it filters by tag, so it gets only the
// files that can have a tagged test: those that contain a module tag `git` or a quoted `git`.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildDependencies, fileFilters, isTestFile } from "./flake-gate.mjs";
import { vitestPackages } from "./test-tags.mjs";
import { workingFiles } from "./working-files.mjs";

const mentionsGitTag = (source) => /@module-tag\s+git\b|(["'`])git\1/u.test(source);

/**
 * Returns the Vitest packages that have test files that can contain a test tagged `git`, each with
 * those `files` relative to the repository root.
 *
 * Leaves out `@usine/web`: Vitest starts its browser to import a file, even when the file has no
 * tagged test, and the job has no browser.
 */
const gitTestPackages = () =>
  vitestPackages()
    .filter(({ manifest }) => manifest.name !== "@usine/web")
    .map((pkg) => ({
      ...pkg,
      files: workingFiles(pkg.path).filter(
        (file) => isTestFile(file) && mentionsGitTag(readFileSync(file, "utf8")),
      ),
    }))
    .filter(({ files }) => files.length > 0);

const main = () => {
  const packages = gitTestPackages();
  if (packages.length === 0) throw new Error("No test file mentions the tag git");
  // Arguments after `--` change the hash of every task in a turbo run, so the builds run first,
  // without them, to use the build cache.
  buildDependencies(packages);
  for (const { path, manifest, files } of packages) {
    console.log(`${manifest.name}: ${files.length} files that mention the tag git`);
    const result = spawnSync(
      "pnpm",
      [
        "turbo",
        "run",
        "test",
        "--only",
        `--filter=${manifest.name}`,
        "--",
        ...fileFilters(path, files),
        "--tags-filter=git",
        // The files of a package can have no tagged test, and its test script can exclude some of
        // them, such as test/integration.
        "--passWithNoTests",
      ],
      { stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
