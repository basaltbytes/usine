import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const timingFixture = (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "timing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pkg = join(cwd, "packages/example");
  for (const dir of ["apps", "tooling", "packages/example/test"])
    mkdirSync(join(cwd, dir), { recursive: true });
  symlinkSync(
    new URL("../../packages/core/node_modules", import.meta.url),
    join(pkg, "node_modules"),
  );
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "example",
      scripts: { test: "vitest run --exclude 'test/integration/**'" },
    }),
  );
  writeFileSync(
    join(pkg, "vitest.config.mjs"),
    'export default { test: { tags: [{ name: "timing" }] } };',
  );
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
    });
  git("init", "--quiet");
  const run = (script, ...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` },
    });
  return { cwd, pkg, git, run };
};
