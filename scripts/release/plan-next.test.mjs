import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { generateManifest } from "../../.github/release/generate-manifest.mjs";
import { verifyNext } from "../../.github/release/next-channel.mjs";
import { planNext } from "./plan-next.mjs";

const contract = "455bdcdcb7df3ca8";

const ci = (sha) => ({
  action: "completed",
  workflow_run: {
    path: ".github/workflows/ci.yml",
    head_branch: "main",
    head_sha: sha,
    head_repository: { full_name: "basaltbytes/usine" },
    event: "push",
    conclusion: "success",
  },
});
const dispatch = { eventName: "workflow_dispatch", event: { inputs: { channel: "next" } } };

function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), "usine-next-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "-b", "main");
  function commit(files) {
    for (const [file, contents] of Object.entries(files)) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      if (contents === null) rmSync(path);
      else writeFileSync(path, contents);
    }
    git("add", ".");
    git(
      "-c",
      "user.name=Release tests",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "test",
    );
    return git("rev-parse", "HEAD");
  }
  const base = commit({ "apps/rune/src/main.rs": "fn main() {}" });
  const version = `0.10.1-next.903.g${base.slice(0, 7)}.1.1`;
  git("tag", `desktop-v${version}`);
  const published = { version, api_contract: contract };
  const decide = (sha, overrides = {}) =>
    planNext({
      cwd,
      sha,
      main: git("rev-parse", "HEAD"),
      published,
      contract,
      run: 904,
      eventName: "workflow_run",
      event: ci(sha),
      ...overrides,
    });
  return { cwd, base, commit, git, decide, published };
}

test("a docs merge still ships an app change missed by the previous release", (t) => {
  const { commit, decide, git } = history(t);
  const failed = commit({ "apps/rune/src/main.rs": "fn main() { launch() }" });
  git("tag", "desktop-next", failed);
  const head = commit({ "docs/guide.md": "Docs" });
  assert.equal(decide(head).publish, true);
});

test("only changes to shipped desktop inputs start a Mac build", (t) => {
  const { commit, decide } = history(t);
  const ignored = commit({
    "apps/server/src/http.ts": "server",
    "apps/web/src/app.tsx": "web",
    "packages/api/src/versions.ts": "documentation",
    "apps/rune/src/ui/board/tests.rs": "test",
    "apps/rune/crates/core/src/runtime/wave_b1_tests.rs": "test",
    "apps/rune/src/ui/tests_invariants.rs": "test",
    "apps/rune/crates/core/src/flow/tests/drafts.rs": "test",
    "apps/rune/docs/releasing.md": "instructions",
    "apps/rune/scripts/validate-macos-app.sh": "test",
    "apps/rune/packaging/homebrew/usine.rb.in": "stable",
    ".github/workflows/release.yml": "pipeline",
    "pnpm-lock.yaml": "dependency",
  });
  assert.equal(decide(ignored).publish, false);
  let previous;
  for (const path of [
    "apps/rune/crates/core/src/version_gate.rs",
    "apps/rune/crates/core/build.rs",
    "apps/rune/Cargo.lock",
    "apps/rune/crates/core/Cargo.toml",
    "apps/rune/src/ui/board.rs",
    "apps/rune/packaging/macos/AppIcon.icns",
    "apps/rune/packaging/linux/build.Dockerfile",
    "apps/rune/packaging/linux/nfpm.yaml.in",
    "apps/rune/packaging/windows/usine.iss",
    "apps/rune/packaging/node-runtime.json",
    "apps/rune/scripts/bundle-macos.sh",
    "apps/rune/scripts/package-linux.sh",
    "apps/rune/scripts/package-windows.ps1",
    "apps/rune/scripts/stage-node.mjs",
    "apps/rune/scripts/stage-server.mjs",
    ".github/release/dmg-background.tiff",
    ".github/release/build-macos-dmg.sh",
    ".github/release/check-glibc-floor.sh",
    ".github/release/install-linux.sh",
    ".github/release/write-dmg-dsstore.py",
    ".github/release/sign-linux.sh",
    ".github/release/sign-macos.sh",
    ".github/release/Node.entitlements",
    ".github/release/Usine.entitlements",
  ]) {
    const head = commit({ ...(previous && { [previous]: null }), [path]: "input" });
    assert.equal(decide(head).publish, true, path);
    previous = path;
  }
});

test("the built API fingerprint catches a wire change outside the desktop and API folders", (t) => {
  const { commit, decide, published } = history(t);
  const head = commit({ "packages/core/src/status.ts": "shared schema" });
  assert.equal(decide(head).publish, false);
  assert.equal(decide(head, { contract: "0123456789abcdef" }).publish, true);
  assert.throws(() => decide(head, { contract: "" }), /fingerprint/);
  assert.throws(
    () => decide(head, { published: { ...published, api_contract: "invalid" } }),
    /fingerprint/,
  );
});

test("a superseded run, a rollback, and a repeated run cannot replace a newer app", (t) => {
  const { base, commit, decide } = history(t);
  const first = commit({ "apps/rune/src/main.rs": "fn first() {}" });
  const current = commit({ "apps/rune/src/main.rs": "fn current() {}" });
  assert.equal(decide(first).publish, false);
  assert.equal(decide(current, { run: 902 }).publish, false);
  assert.equal(decide(current, { run: 903 }).publish, false);
  assert.equal(decide(current, { ...dispatch, main: base }).publish, false);
});

test("rerunning CI on an already published version skips Next, a fresh manual dispatch can force it", (t) => {
  const { base, decide } = history(t);
  assert.equal(decide(base).publish, false);
  assert.equal(decide(base, dispatch).publish, true);
});

test("the first release bootstraps the channel and a legacy API change records a contract", (t) => {
  const { base, decide, published, commit } = history(t);
  assert.equal(decide(base, { published: undefined }).publish, true);
  assert.equal(decide(base, { published: { version: published.version } }).publish, false);
  const candidate = commit({ "packages/api/src/versions.ts": "new schema" });
  assert.equal(decide(candidate, { published: { version: published.version } }).publish, true);
});

test("only successful push CI from this repository on the exact main commit authorizes Next", (t) => {
  const { base, commit, decide } = history(t);
  const head = commit({ "apps/rune/src/main.rs": "fn app() {}" });
  for (const change of [
    { event: "pull_request" },
    { event: "workflow_dispatch" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
    { path: ".github/workflows/other.yml" },
    { head_branch: "topic" },
    { head_sha: base },
    { head_repository: { full_name: "fork/usine" } },
    { head_repository: null },
  ]) {
    const event = ci(head);
    Object.assign(event.workflow_run, change);
    assert.equal(decide(head, { event }).publish, false, JSON.stringify(change));
  }
  assert.equal(decide(head, { eventName: "push" }).publish, false);
  assert.equal(
    decide(head, { eventName: "workflow_dispatch", event: { inputs: { channel: "check" } } })
      .publish,
    false,
  );
});

test("the workflow reads the verified channel manifest and refuses a partial upload", (t) => {
  const { cwd, base, published } = history(t);
  const channel = join(cwd, "published");
  const artifacts = join(cwd, "signed");
  mkdirSync(channel);
  mkdirSync(artifacts);
  writeFileSync(join(artifacts, `usine-${published.version}-macos-arm64.zip`), "signed");
  const manifest = JSON.stringify(
    generateManifest({
      version: published.version,
      tag: `desktop-v${published.version}`,
      channel: "next",
      artifactsDir: artifacts,
      apiContract: contract,
    }),
  );
  writeFileSync(join(channel, "next.json"), manifest);
  writeFileSync(
    join(channel, "SHA256SUMS"),
    `${"a".repeat(64)}  install-linux.sh\n${createHash("sha256").update(manifest).digest("hex")}  next.json\n`,
  );
  writeFileSync(join(cwd, "ci.json"), JSON.stringify(ci(base)));
  mkdirSync(join(cwd, "packages/api/dist"), { recursive: true });
  writeFileSync(join(cwd, "packages/api/dist/contract.txt"), contract);
  const run = () =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./plan-next.mjs", import.meta.url)), channel],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_SHA: base,
          GITHUB_EVENT_NAME: "workflow_run",
          GITHUB_EVENT_PATH: join(cwd, "ci.json"),
          GITHUB_RUN_NUMBER: "904",
          MAIN_SHA: base,
          GITHUB_OUTPUT: join(cwd, "output"),
          GITHUB_STEP_SUMMARY: join(cwd, "summary"),
        },
      },
    );
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(readFileSync(join(cwd, "output"), "utf8"), /^publish=false$/mu);
  writeFileSync(join(channel, "next.json"), manifest + " ");
  const failed = run();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /checksum/);
});

test("a partial job retry cannot move npm backwards or publish an app for an older server", () => {
  const current = "0.10.1-next.903.g7376d45.1.1";
  assert.throws(() => verifyNext(current, { run: 902 }), /superseded/);
  assert.doesNotThrow(() => verifyNext(current, { run: 903 }));
  assert.doesNotThrow(() => verifyNext(current, { run: 904 }));
  assert.doesNotThrow(() => verifyNext(current, { version: current }));
  assert.throws(
    () => verifyNext(current, { version: "0.10.1-next.903.g7376d45.1.2" }),
    /does not match/,
  );
  assert.throws(() => verifyNext("0.10.1", { run: 904 }), /Invalid Next/);
});

test("a rename out of the app counts as a removal, but a full revert cancels it", (t) => {
  const { commit, decide } = history(t);
  const move = commit({ "apps/rune/src/main.rs": null, "apps/rune/tests/main.rs": "fn main() {}" });
  assert.equal(decide(move).publish, true);
  const head = commit({
    "apps/rune/src/main.rs": "fn main() {}",
    "apps/rune/tests/main.rs": null,
    "README.md": "reverted",
  });
  assert.equal(decide(head).publish, false);
});

test("a mismatched checkout or version tag cannot authorize a release", (t) => {
  const { base, commit, decide, git, published } = history(t);
  const head = commit({ "apps/rune/src/main.rs": "fn main() { boot() }" });
  assert.throws(() => decide(base, { main: base }), /Checkout/);
  git("tag", "-f", `desktop-v${published.version}`, head);
  assert.throws(() => decide(head), /Published tag/);
});

test("server and documentation changes skip a build even with a legacy manifest", (t) => {
  const { commit, decide, published } = history(t);
  const sha = commit({
    "apps/docs/src/content/docs/guide.md": "help",
    "apps/server/src/http.ts": "server-only",
  });
  assert.equal(decide(sha, { published: { version: published.version } }).publish, false);
});
