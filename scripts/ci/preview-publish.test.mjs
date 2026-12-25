import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./preview-publish.mjs", import.meta.url));
const sha = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const preview = (name) => `/basaltbytes/usine/${name}@${sha}`;
const serverError = "Server error (500). Retrying in 1s (attempt 1/3)...";

// Runs the script in a workspace with two public packages and a private one. `pnpm` is a stub that
// prints `errors` and fails, and `stored` lists the packages that pkg.pr.new serves.
async function publish(t, { errors, stored }) {
  const cwd = mkdtempSync(join(tmpdir(), "preview-publish-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [folder, manifest] of [
    ["apps/server", { name: "@usine/server" }],
    ["packages/core", { name: "@usine/core" }],
    ["packages/internal", { name: "@usine/internal", private: true }],
  ]) {
    mkdirSync(join(cwd, folder), { recursive: true });
    writeFileSync(join(cwd, folder, "package.json"), JSON.stringify(manifest));
  }
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(cwd, "errors"), `${errors.join("\n")}\n`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\ncat errors >&2\nexit 1\n", { mode: 0o755 });

  const served = new Set(stored.map(preview));
  const service = createServer((request, response) => {
    response.writeHead(served.has(decodeURIComponent(request.url)) ? 200 : 404).end();
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => new Promise((resolve) => service.close(resolve)));

  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script],
      {
        cwd,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          API_URL: `http://127.0.0.1:${service.address().port}`,
          GITHUB_REPOSITORY: "basaltbytes/usine",
          PREVIEW_SHA: sha,
        },
      },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }),
    );
  });
}

for (const refusal of [
  'Publishing failed (404): {"message":"There is no workflow defined for T32LPgkBjf"}',
  `Publishing failed (409): {"message":"Package already exists for @usine/core@${sha}."}`,
]) {
  test(`a refused retry passes when every package is stored: ${refusal.slice(0, 23)}`, async (t) => {
    const result = await publish(t, {
      errors: [serverError, refusal],
      stored: ["@usine/server", "@usine/core"],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^::warning /mu);
  });
}

test("a refused retry fails when a package is missing, and the log names it", async (t) => {
  const result = await publish(t, {
    errors: [serverError, "Publishing failed (404): There is no workflow defined for T32LPgkBjf"],
    stored: ["@usine/server"],
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@usine\/core@/u);
  assert.doesNotMatch(result.stderr, /@usine\/(?:server|internal)@/u);
});

test("another publish error fails even when every package is stored", async (t) => {
  for (const errors of [
    ["Publishing failed (404): There is no workflow defined for T32LPgkBjf"],
    [serverError, "Publishing failed (413): Payload too large"],
  ]) {
    const result = await publish(t, { errors, stored: ["@usine/server", "@usine/core"] });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /::warning/u);
  }
});
