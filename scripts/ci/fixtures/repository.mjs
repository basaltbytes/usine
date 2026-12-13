import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function repository(t, check) {
  const cwd = mkdtempSync(join(tmpdir(), `${check}-`));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  const script = fileURLToPath(new URL(`../${check}.mjs`, import.meta.url));
  function write(path, content = "") {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    git,
    write,
    baseline: (entries) => write(`scripts/ci/${check}.json`, JSON.stringify(entries)),
    run: () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" }),
  };
}
