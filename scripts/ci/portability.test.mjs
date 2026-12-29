import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = new URL("../../.github/workflows/", import.meta.url);
const workflow = parse(readFileSync(new URL("ci.yml", root), "utf8"));

test("the macOS path check ignores changes made only on the base branch", (t) => {
  const job = workflow.jobs["macos-changes"];
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job["runs-on"], "ubuntu-latest");
  const checkout = job.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0);
  const paths = job.steps.find(({ id }) => id === "paths");
  assert.equal(paths.env.BASE, "${{ github.event.pull_request.base.sha }}");
  assert.equal(paths.env.HEAD, "${{ github.event.pull_request.head.sha }}");
  assert.equal(job.outputs.changed, "${{ steps.paths.outputs.changed }}");
  assert.equal(job.outputs.rune, "${{ steps.paths.outputs.rune }}");

  const cwd = mkdtempSync(join(tmpdir(), "macos-paths-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet");
  git("commit", "--allow-empty", "-qm", "common ancestor");
  const ancestor = git("rev-parse", "HEAD");
  const commitFile = (dir, filename) => {
    mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(join(cwd, dir, filename), "");
    git("add", dir);
    git("commit", "-qm", `${dir}/${filename}`);
    return git("rev-parse", "HEAD");
  };
  commitFile("packages/executor", "base-only");
  // Not the first commit after the ancestor: the same commit in the loop would get the same SHA.
  const base = commitFile("apps/rune", "Cargo.lock");
  const output = join(cwd, "output");
  for (const [dir, filename, expected] of [
    [".github/workflows", "macos.yml", "changed=true"],
    [".github/workflows", "ci.yml", ""],
    ["packages/agents", "pr-only", "changed=true"],
    ["packages/executor", "pr-only", "changed=true"],
    ["apps/server", "pr-only", "changed=true"],
    ["packages/core", "pr-only", ""],
    ["apps/rune", "Cargo.lock", "rune=true"],
    ["apps/rune", "Cargo.toml", "rune=true"],
    ["apps/rune/crates/core/src/updater", "service.rs", "rune=true"],
    ["apps/rune/tests", "macos_relaunch.rs", "rune=true"],
    ["apps/rune/crates/core", "Cargo.toml", ""],
    ["apps/rune/src", "main.rs", ""],
  ]) {
    git("checkout", "--quiet", "--detach", ancestor);
    const head = commitFile(dir, filename);
    writeFileSync(output, "");
    execFileSync("bash", ["-e", "-c", paths.run], {
      cwd,
      env: {
        ...process.env,
        BASE: base,
        HEAD: head,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(readFileSync(output, "utf8").trim(), expected, `${dir}/${filename}`);
  }
});
