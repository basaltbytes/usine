// Runs the tests tagged `git` on the job's version of Git.
//
// Vitest imports every test file that it is given before it filters by tag, so it gets only the
// files that have the tag.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDependencies } from "./flake-gate.mjs";
import { hasGitTag, vitestPackages } from "./test-tags.mjs";
import { workingFiles } from "./working-files.mjs";

/**
 * Returns the Vitest packages that have test files tagged `git`, each with those `files` relative
 * to the repository root.
 */
export const gitTestPackages = () =>
  vitestPackages()
    .map((pkg) => ({
      ...pkg,
      files: workingFiles(pkg.path).filter(
        (file) => file.includes(".test.") && hasGitTag(readFileSync(file, "utf8")),
      ),
    }))
    .filter(({ files }) => files.length > 0);

const main = () => {
  const packages = gitTestPackages();
  if (packages.length === 0) throw new Error("No test file has // @module-tag git");
  // Arguments after `--` change the hash of every task in a turbo run, so the builds run first,
  // without them, to use the build cache.
  buildDependencies(packages);
  for (const { path, manifest, files } of packages) {
    console.log(`${manifest.name}: ${files.length} files tagged git`);
    const result = spawnSync(
      "pnpm",
      [
        "turbo",
        "run",
        "test",
        "--only",
        `--filter=${manifest.name}`,
        "--",
        ...files.map((file) => `./${relative(path, file)}`),
        "--tags-filter=git",
        // A package's test script can exclude some of the files, such as test/integration.
        "--passWithNoTests",
      ],
      { stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
