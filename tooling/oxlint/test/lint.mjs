import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const repositoryConfiguration = JSON.parse(readFileSync(join(root, ".oxlintrc.json"), "utf8"));
const configuration = JSON.stringify({
  ...repositoryConfiguration,
  jsPlugins: repositoryConfiguration.jsPlugins.map((plugin) =>
    typeof plugin === "object" && plugin.specifier.startsWith(".")
      ? { ...plugin, specifier: join(root, plugin.specifier) }
      : plugin,
  ),
});

/**
 * Lints `source` as the file at `path`, relative to the repository root, and returns the oxlint
 * process result. The file is written in a temporary folder outside the repository that holds the
 * repository's oxlint configuration and links its `node_modules`.
 */
export const lintAs = (path, source) => {
  const mirror = mkdtempSync(join(tmpdir(), "oxlint-probe-"));
  try {
    writeFileSync(join(mirror, ".oxlintrc.json"), configuration);
    symlinkSync(join(root, "node_modules"), join(mirror, "node_modules"));
    const probe = join(mirror, path);
    mkdirSync(dirname(probe), { recursive: true });
    writeFileSync(probe, source);
    return spawnSync(
      join(root, "node_modules/.bin/oxlint"),
      ["--config", join(mirror, ".oxlintrc.json"), probe],
      { cwd: root, encoding: "utf8" },
    );
  } finally {
    rmSync(mirror, { recursive: true });
  }
};

/** Lints `source` as `filename` under `apps/web/src`. */
export const lint = (filename, source) => lintAs(join("apps/web/src", filename), source);
