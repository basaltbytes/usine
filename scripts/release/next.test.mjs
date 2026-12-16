import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { nextSnapshotVersion, publishNext, writeGitHubOutput } from "./next.mjs";

const repositoryUrl = "git+https://github.com/basaltbytes/usine.git";
const tlogConflict = {
  code: 1,
  output:
    "[TLOG_CREATE_ENTRY_ERROR] error creating tlog entry - (409) an equivalent entry already exists",
};
const stagedConflict = {
  code: 1,
  output: '[E409] Cannot publish over previously staged version "1.0.1"',
};
const logUnavailable = {
  code: 1,
  output: "[TLOG_CREATE_ENTRY_ERROR] error creating tlog entry - (500) internal server error",
};
const success = { code: 0, output: "Published", lag: 0 };
const lagging = { code: 0, output: "Published", lag: 4 };
const neverPublic = { code: 0, output: "Published", lag: Infinity };

function events(t) {
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(JSON.parse(line)));
  return logged;
}

const twoPackages = [
  ["@usine-test/core", "1.0.0"],
  ["@usine-test/app", "2.3.4"],
];
const threePackages = [...twoPackages, ["@usine-test/cli", "0.4.0"]];

async function fixture(t, outcomes, members = twoPackages, unknown = []) {
  const directory = await mkdtemp(join(tmpdir(), "usine-next-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const packages = [];
  for (const [name, version] of members) {
    const folder = name.split("/")[1];
    const file = join(directory, folder, "package.json");
    await mkdir(dirname(file));
    const manifest = { name, version, repository: { url: repositoryUrl, directory: folder } };
    await writeFile(file, JSON.stringify(manifest));
    packages.push({ file, manifest });
  }
  const visible = new Map();
  const staged = new Set();
  let unrevealed = [];
  let lag = 0;
  const reveal = () => {
    for (const manifest of unrevealed)
      visible.set(`/${manifest.name}/${manifest.version}`, manifest);
    unrevealed = [];
  };
  const known = new Set(
    members.map(([name]) => `/${name}`).filter((path) => !unknown.includes(path.slice(1))),
  );
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url);
    if (known.has(path)) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ name: path.slice(1) }));
      return;
    }
    const manifest = visible.get(path);
    response.writeHead(manifest ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(manifest ?? { error: "Not found" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const builds = [];
  const publishes = [];
  const delays = [];
  const warnings = [];
  const manifests = () =>
    Promise.all(packages.map(async ({ file }) => JSON.parse(await readFile(file, "utf8"))));
  const command = async (args, options) => {
    const current = await manifests();
    if (args[0] === "build") {
      builds.push(current);
      return success;
    }
    assert.deepEqual(args, ["publish", "--tag", "next", "--no-git-checks", "--provenance"]);
    const { name, version } =
      current[packages.findIndex(({ file }) => dirname(file) === options.cwd)];
    publishes.push({ name, version });
    if (staged.has(`${name}@${version}`)) return stagedConflict;
    const outcome = outcomes.shift() ?? success;
    if (outcome.code !== 0 && outcome !== logUnavailable) staged.add(`${name}@${version}`);
    if (outcome.code === 0) {
      unrevealed.push({ name, version });
      lag = outcome.lag;
      if (lag === 0) reveal();
    }
    return outcome;
  };
  const input = { run: "312", sha: "1a2b3c4", runAttempt: "1", packages, root: directory };
  const services = {
    command,
    wait: async (ms) => {
      delays.push(ms);
      if (unrevealed.length > 0 && --lag === 0) reveal();
    },
    registry,
    warn: (warning) => warnings.push(warning),
  };
  return { input, services, builds, publishes, delays, visible, warnings };
}

for (const [label, failure] of [
  ["Sigstore 409", tlogConflict],
  ["staged version", stagedConflict],
]) {
  test(`recovers from a ${label} conflict with a rebuilt, complete snapshot`, async (t) => {
    const f = await fixture(t, [failure]);
    await publishNext(f.input, f.services);
    assert.equal(f.builds.length, 2);
    assert.deepEqual(f.delays, [15_000]);
    assert.deepEqual(
      f.publishes.map(({ version }) => version),
      ["1.0.1-next.312.g1a2b3c4.1.1", "1.0.1-next.312.g1a2b3c4.1.2", "2.3.5-next.312.g1a2b3c4.1.2"],
    );
    assert.equal(f.visible.size, 2);
  });
}

test("rebuilds fresh versions when a TLOG retry encounters another staged conflict", async (t) => {
  const f = await fixture(t, [tlogConflict, stagedConflict]);
  await publishNext(f.input, f.services);
  assert.equal(f.publishes.length, 4);
  assert.deepEqual(f.delays, [15_000, 30_000]);
  assert.equal(new Set(f.publishes.map(({ version }) => version)).size, 4);
  assert.equal(f.visible.size, 2);
});

test("a GitHub job rerun uses new versions without changing the next patch", async (t) => {
  const f = await fixture(t, []);
  await publishNext(f.input, f.services);
  await publishNext({ ...f.input, runAttempt: "2" }, f.services);
  assert.equal(f.publishes[2].version, "1.0.1-next.312.g1a2b3c4.2.1");
});

test("stops after three transient failures", async (t) => {
  const f = await fixture(t, [tlogConflict, tlogConflict, tlogConflict]);
  await assert.rejects(publishNext(f.input, f.services), /failed after 3 attempts/);
  assert.equal(f.publishes.length, 3);
  assert.deepEqual(f.delays, [15_000, 30_000]);
});

test("does not retry authorization errors, unrelated conflicts, or other Sigstore failures", async (t) => {
  for (const output of ["[E403] Forbidden", "[E409] Version exists"]) {
    const f = await fixture(t, [{ code: 1, output }]);
    await assert.rejects(publishNext(f.input, f.services), /Snapshot publish failed/);
    assert.equal(f.publishes.length, 1);
    assert.deepEqual(f.delays, []);
  }
});

test("republishes only the package whose transparency log upload got a 500", async (t) => {
  const f = await fixture(t, [success, success, logUnavailable], threePackages);
  const logged = events(t);
  await publishNext(f.input, f.services);
  assert.equal(f.builds.length, 1);
  assert.deepEqual(
    f.publishes.map(({ name, version }) => `${name}@${version}`),
    [
      "@usine-test/core@1.0.1-next.312.g1a2b3c4.1.1",
      "@usine-test/app@2.3.5-next.312.g1a2b3c4.1.1",
      "@usine-test/cli@0.4.1-next.312.g1a2b3c4.1.1",
      "@usine-test/cli@0.4.1-next.312.g1a2b3c4.1.1",
    ],
  );
  assert.deepEqual(f.delays, [15_000]);
  assert.equal(f.visible.size, 3);
  assert.deepEqual(
    logged.filter(({ event }) => event === "next_publish_upload_retry"),
    [
      {
        event: "next_publish_upload_retry",
        package: "@usine-test/cli@0.4.1-next.312.g1a2b3c4.1.1",
        try: 1,
        delayMs: 15_000,
      },
    ],
  );
});

test("fails and names the package after eight transparency log 500s in a row", async (t) => {
  const f = await fixture(t, [success, ...Array(8).fill(logUnavailable)]);
  events(t);
  await assert.rejects(
    publishNext(f.input, f.services),
    new Error(
      "Snapshot publish failed for @usine-test/app@2.3.5-next.312.g1a2b3c4.1.1 after 8 transparency log uploads; already published: @usine-test/core@1.0.1-next.312.g1a2b3c4.1.1",
    ),
  );
  assert.equal(f.builds.length, 1);
  assert.equal(f.publishes.length, 9);
  assert.deepEqual(f.delays, Array(7).fill(15_000));
});

test("a build failure stops before publishing", async (t) => {
  const f = await fixture(t, []);
  await assert.rejects(
    publishNext(f.input, {
      ...f.services,
      command: async () => ({ code: 1, output: "Build failed" }),
    }),
    /Snapshot build failed/,
  );
  assert.deepEqual(f.publishes, []);
});

test("waits for a successful upload to become public without republishing", async (t) => {
  const f = await fixture(t, [lagging, lagging]);
  const logged = events(t);
  await publishNext(f.input, f.services);
  assert.equal(f.publishes.length, 2);
  assert.deepEqual(f.delays, [10_000, 15_000, 20_000, 25_000]);
  assert.equal(f.visible.size, 2);
  assert.ok(!logged.some(({ event }) => event === "next_publish_retry"));
  assert.deepEqual(logged.at(-1), {
    event: "next_publish_completed",
    attempt: 1,
    suffix: "next.312.g1a2b3c4.1.1",
    server_version: "1.0.1-next.312.g1a2b3c4.1.1",
    check: 5,
    waitedMs: 70_000,
  });
});

test("warns without failing or republishing when a successful upload stays private for ten minutes", async (t) => {
  const f = await fixture(t, [neverPublic, neverPublic]);
  const logged = events(t);
  await publishNext(f.input, f.services);
  assert.equal(f.publishes.length, 2);
  assert.deepEqual(f.delays.slice(0, 6), [10_000, 15_000, 20_000, 25_000, 30_000, 30_000]);
  assert.equal(
    f.delays.reduce((total, ms) => total + ms, 0),
    600_000,
  );
  assert.ok(!logged.some(({ event }) => event === "next_publish_retry"));
  const pending = [
    "@usine-test/core@1.0.1-next.312.g1a2b3c4.1.1",
    "@usine-test/app@2.3.5-next.312.g1a2b3c4.1.1",
  ];
  assert.deepEqual(logged.at(-1), {
    event: "next_publish_slow",
    attempt: 1,
    suffix: "next.312.g1a2b3c4.1.1",
    server_version: "1.0.1-next.312.g1a2b3c4.1.1",
    waitedMs: 600_000,
    packages: pending,
  });
  assert.equal(f.warnings.length, 1);
  const [warning] = f.warnings;
  assert.equal(warning.title, "Snapshot versions not public yet");
  assert.equal(
    warning.message,
    `npm accepted every snapshot, but 2 of 2 versions are not public after 10 minutes: ${pending.join(", ")}`,
  );
  for (const name of pending) assert.ok(warning.summary.includes(`- \`${name}\``));
});

test("names only the versions that are still private", async (t) => {
  const f = await fixture(t, [neverPublic, neverPublic]);
  events(t);
  const [core] = f.input.packages;
  f.visible.set("/@usine-test/core/1.0.1-next.312.g1a2b3c4.1.1", {
    name: core.manifest.name,
    version: "1.0.1-next.312.g1a2b3c4.1.1",
  });
  await publishNext(f.input, f.services);
  assert.deepEqual(
    f.warnings.map(({ message }) => message),
    [
      "npm accepted every snapshot, but 1 of 2 versions are not public after 10 minutes: @usine-test/app@2.3.5-next.312.g1a2b3c4.1.1",
    ],
  );
  assert.ok(!f.warnings[0].summary.includes("@usine-test/core"));
});

test("a successful snapshot that becomes public raises no warning", async (t) => {
  const f = await fixture(t, [lagging, lagging]);
  events(t);
  await publishNext(f.input, f.services);
  assert.deepEqual(f.warnings, []);
});

for (const [label, repository, message] of [
  ["missing repository", undefined, /@usine-test\/app.*repository\.url/],
  ["missing repository.url", { directory: "app" }, /@usine-test\/app.*repository\.url/],
  [
    "wrong repository.url",
    { url: "https://example.com", directory: "app" },
    /@usine-test\/app.*repository\.url/,
  ],
  [
    "wrong repository.directory",
    { url: repositoryUrl, directory: "core" },
    /@usine-test\/app.*repository\.directory.*app/,
  ],
]) {
  test(`stops before publishing any package when a later package has a ${label}`, async (t) => {
    const f = await fixture(t, []);
    f.input.packages[1].manifest.repository = repository;
    await assert.rejects(publishNext(f.input, f.services), message);
    assert.deepEqual(f.builds, []);
    assert.deepEqual(f.publishes, []);
  });
}

test("stops before building when npm doesn't know a package yet", async (t) => {
  const f = await fixture(t, [], threePackages, ["@usine-test/cli"]);
  const logged = events(t);
  await assert.rejects(publishNext(f.input, f.services), (error) => {
    assert.match(error.message, /@usine-test\/cli/);
    assert.doesNotMatch(error.message, /@usine-test\/(core|app)/);
    return true;
  });
  assert.deepEqual(f.builds, []);
  assert.deepEqual(f.publishes, []);
  assert.deepEqual(
    await Promise.all(
      f.input.packages.map(async ({ file }) => JSON.parse(await readFile(file, "utf8"))),
    ),
    f.input.packages.map(({ manifest }) => manifest),
  );
  assert.deepEqual(logged, [
    { event: "next_publish_unknown_packages", packages: ["@usine-test/cli"] },
  ]);
});

test("returns the @usine/server snapshot version and emits it in structured logs", async (t) => {
  const members = [
    ["@usine-test/core", "1.0.0"],
    ["@usine/server", "0.10.0"],
    ["@usine-test/cli", "0.4.0"],
  ];
  const f = await fixture(t, [tlogConflict], members);
  const logged = events(t);
  const result = await publishNext(f.input, f.services);
  assert.deepEqual(result, {
    version: "0.10.1-next.312.g1a2b3c4.1.2",
    attempt: 2,
    suffix: "next.312.g1a2b3c4.1.2",
    versions: [
      { name: "@usine-test/core", version: "1.0.1-next.312.g1a2b3c4.1.2" },
      { name: "@usine/server", version: "0.10.1-next.312.g1a2b3c4.1.2" },
      { name: "@usine-test/cli", version: "0.4.1-next.312.g1a2b3c4.1.2" },
    ],
  });
  assert.equal(logged.at(-1).event, "next_publish_completed");
  assert.equal(logged.at(-1).server_version, "0.10.1-next.312.g1a2b3c4.1.2");
});

test("writes server_version to GITHUB_OUTPUT without overwriting existing lines", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "usine-next-output-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputFile = join(directory, "github-output");
  await writeFile(outputFile, "existing=true\n");

  writeGitHubOutput(undefined, "0.10.1-next.312.g1a2b3c4.1.1");
  writeGitHubOutput(outputFile, "0.10.1-next.312.g1a2b3c4.1.1");

  assert.equal(
    await readFile(outputFile, "utf8"),
    "existing=true\nserver_version=0.10.1-next.312.g1a2b3c4.1.1\n",
  );
  assert.throws(
    () => writeGitHubOutput(outputFile, "0.10.1-next.1\ninjected=1"),
    /Invalid snapshot version/,
  );
});

test("computes next snapshot versions by bumping the patch of each base version", () => {
  assert.equal(
    nextSnapshotVersion("0.10.0", "next.312.g1a2b3c4.1.1"),
    "0.10.1-next.312.g1a2b3c4.1.1",
  );
  assert.equal(
    nextSnapshotVersion("0.4.2", "next.312.g1a2b3c4.1.1"),
    "0.4.3-next.312.g1a2b3c4.1.1",
  );
  assert.equal(
    nextSnapshotVersion("1.2.3-rc.1", "next.312.g1a2b3c4.1.1"),
    "1.2.4-next.312.g1a2b3c4.1.1",
  );
  assert.throws(() => nextSnapshotVersion("not-semver", "next.1"), /Invalid snapshot version/);
  assert.throws(() => nextSnapshotVersion("0.10.0", ""), /Invalid snapshot version/);
});
