import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { contractFingerprint } from "../../packages/api/scripts/contract.mjs";
import {
  classifyCatalog,
  documentDifferences,
  evaluate,
  fetchPublished,
  main,
  PackageNotFound,
  pendingBump,
  readChangesets,
  readTarball,
  RegistryUnreachable,
  requiredBump,
  versionBump,
} from "./api-compatibility.mjs";

const fixtures = new URL("./fixtures/api-compatibility/", import.meta.url);
const fixture = (name) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));
const changesets = (...names) =>
  readChangesets(new URL("changesets/", fixtures).pathname).filter(({ name }) =>
    names.includes(name),
  );

/** The published pair of the fixtures, at `version`. */
const published = (version = "0.2.0") => ({
  status: "published",
  version,
  document: fixture("openapi.json"),
  catalog: fixture("en.json"),
});

/** What the build packs: the fixtures, changed by `change`. */
const generated = (change = () => {}) => {
  const files = {
    version: "0.2.0",
    document: fixture("openapi.json"),
    catalog: fixture("en.json"),
  };
  change(files);
  return files;
};

const renameResponseField = ({ document }) => {
  const run = document.components.schemas.RunView;
  run.properties.status = run.properties.state;
  delete run.properties.state;
  run.required = ["id", "status"];
};

const removeCode = ({ catalog }) => {
  delete catalog.messages["run.not_found"];
};

test("a pull request that changes a response field fails without a minor bump of @usine/api", () => {
  for (const pending of [[], ["server-minor.md"], ["api-patch.md", "server-minor.md"]]) {
    const result = evaluate({
      generated: generated(renameResponseField),
      published: published(),
      localVersion: "0.2.0",
      changesets: changesets(...pending),
    });
    assert.equal(result.outcome, "fail", pending.join(", "));
    assert.match(
      result.lines.join("\n"),
      /\/components\/schemas\/RunView\/properties\/state is removed/u,
    );
    assert.match(result.lines.at(-1), /need a minor bump of @usine\/api/u);
    assert.match(result.lines.at(-1), /"@usine\/api": minor/u);
  }
  const bumped = evaluate({
    generated: generated(renameResponseField),
    published: published(),
    localVersion: "0.2.0",
    changesets: changesets("api-minor.md", "server-minor.md"),
  });
  assert.equal(bumped.outcome, "pass");
});

test("a pull request that removes a catalog code fails without a minor bump of @usine/api", () => {
  const unbumped = evaluate({
    generated: generated(removeCode),
    published: published(),
    localVersion: "0.2.0",
    changesets: changesets("api-patch.md"),
  });
  assert.equal(unbumped.outcome, "fail");
  assert.match(unbumped.lines.join("\n"), /run\.not_found: the code is removed \(breaking\)/u);
  assert.match(unbumped.lines.at(-1), /only a patch bump/u);
  const bumped = evaluate({
    generated: generated(removeCode),
    published: published(),
    localVersion: "0.2.0",
    changesets: changesets("api-minor.md"),
  });
  assert.equal(bumped.outcome, "pass");
});

test("a contract that npm already has passes without a changeset", () => {
  const result = evaluate({
    generated: generated(),
    published: published(),
    localVersion: "0.2.0",
    changesets: [],
  });
  assert.equal(result.outcome, "pass");
  assert.match(result.lines.at(-1), /is the one of @usine\/api@0\.2\.0/u);
});

test("a release pull request passes with the version that changeset version raised", () => {
  const result = evaluate({
    generated: generated(removeCode),
    published: published("0.2.0"),
    localVersion: "0.3.0",
    changesets: [],
  });
  assert.equal(result.outcome, "pass");
});

test("a tarball that npm has without the files passes with a warning", () => {
  const nothing = evaluate({
    generated: generated(removeCode),
    published: { ...published("0.1.0-next.0"), document: null, catalog: null },
    localVersion: "0.1.0",
    changesets: [],
  });
  assert.equal(nothing.outcome, "warn");
  assert.match(nothing.lines.at(-1), /ships no openapi\.json and no messages\/en\.json/u);
  // With one file published, the check compares it, and still warns about the other.
  const documentOnly = evaluate({
    generated: generated(removeCode),
    published: { ...published(), catalog: null },
    localVersion: "0.2.0",
    changesets: [],
  });
  assert.equal(documentOnly.outcome, "warn");
  assert.match(documentOnly.lines[0], /ships no messages\/en\.json/u);
  const changedDocument = evaluate({
    generated: generated(renameResponseField),
    published: { ...published(), catalog: null },
    localVersion: "0.2.0",
    changesets: [],
  });
  assert.equal(changedDocument.outcome, "fail");
});

test("a packed tarball without the document or the catalog fails", () => {
  const result = evaluate({
    generated: { ...generated(), catalog: null },
    published: published(),
    localVersion: "0.2.0",
    changesets: changesets("api-minor.md"),
  });
  assert.equal(result.outcome, "fail");
  assert.match(result.lines.at(-1), /has no messages\/en\.json/u);
});

test("the catalog's rules classify each change of a code", () => {
  const before = fixture("en.json");
  const change = (edit) => {
    const after = structuredClone(before);
    edit(after.messages);
    return classifyCatalog(before, after).map(({ code, change: level, reason }) => [
      code,
      level,
      reason,
    ]);
  };
  const rejected = "run.operation_rejected";
  assert.deepEqual(
    change(() => {}),
    [],
  );
  assert.deepEqual(
    change((messages) => delete messages["run.not_found"]),
    [["run.not_found", "breaking", "the code is removed"]],
  );
  assert.deepEqual(
    change((messages) => delete messages[rejected].data.properties.state),
    [[rejected, "breaking", "the argument state is removed"]],
  );
  assert.deepEqual(
    change((messages) => (messages[rejected].data.properties.state = { type: "integer" })),
    [[rejected, "breaking", "the type of the argument state changes"]],
  );
  assert.deepEqual(
    change((messages) => (messages["run.not_found"].data.$defs.RunId.minLength = 2)),
    [["run.not_found", "breaking", "the type of the argument runId changes"]],
  );
  assert.deepEqual(
    change((messages) => (messages["run.new"] = messages["run.not_found"])),
    [["run.new", "additive", "the code is added"]],
  );
  assert.deepEqual(
    change((messages) => (messages[rejected].data.properties.reason = { type: "string" })),
    [[rejected, "additive", "the optional argument reason is added"]],
  );
  assert.deepEqual(
    change((messages) => {
      messages[rejected].data.properties.reason = { type: "string" };
      messages[rejected].data.required.push("reason");
    }),
    [[rejected, "breaking", "the required argument reason is added"]],
  );
  assert.deepEqual(
    change((messages) => (messages[rejected].message = "Run {runId} is {state}.")),
    [[rejected, "patch", "its pattern changes"]],
  );
  assert.deepEqual(
    change((messages) => (messages["code_host.token_expired"].title = "Token expired")),
    [["code_host.token_expired", "patch", "its title changes"]],
  );
  // A description, or a definition inlined instead of referenced, doesn't change a type.
  assert.deepEqual(
    change((messages) => {
      messages[rejected].data.properties.state.description = "The run's state.";
      messages["run.not_found"].data = {
        type: "object",
        required: ["runId"],
        properties: { runId: { minLength: 1, type: "string" } },
      };
    }),
    [],
  );
  // An argument may be named like an annotation.
  const titled = structuredClone(before);
  titled.messages[rejected].data.properties.title = { type: "string" };
  const untitled = structuredClone(titled);
  untitled.messages[rejected].data.properties.title = { type: "boolean" };
  assert.deepEqual(
    classifyCatalog(titled, untitled).map(({ reason }) => reason),
    ["the type of the argument title changes"],
  );
});

test("documents differ by everything but info.version", () => {
  const before = fixture("openapi.json");
  const after = structuredClone(before);
  after.info.version = "0.3.0";
  assert.deepEqual(documentDifferences(before, after), []);
  after.paths["/api/runs/{runId}"].get.responses["200"].description = "A run.";
  assert.deepEqual(documentDifferences(before, after), [
    "/paths/~1api~1runs~1{runId}/get/responses/200/description changes",
  ]);
});

test("the bump that a difference needs depends on the published major", () => {
  const removed = [{ code: "a.b", change: "breaking", reason: "the code is removed" }];
  const added = [{ code: "a.c", change: "additive", reason: "the code is added" }];
  const pattern = [{ code: "a.d", change: "patch", reason: "its pattern changes" }];
  const none = { documentChanged: false, catalogChanges: [] };
  assert.equal(requiredBump("0.4.0", none), "none");
  assert.equal(requiredBump("0.4.0", { documentChanged: false, catalogChanges: pattern }), "minor");
  assert.equal(requiredBump("0.4.0", { documentChanged: true, catalogChanges: [] }), "minor");
  assert.equal(requiredBump("1.2.0", none), "none");
  assert.equal(requiredBump("1.2.0", { documentChanged: false, catalogChanges: pattern }), "patch");
  assert.equal(requiredBump("1.2.0", { documentChanged: false, catalogChanges: added }), "minor");
  assert.equal(requiredBump("1.2.0", { documentChanged: true, catalogChanges: pattern }), "minor");
  assert.equal(
    requiredBump("1.2.0", { documentChanged: false, catalogChanges: [...added, ...removed] }),
    "major",
  );
});

test("pending changesets bump @usine/api by their highest level", () => {
  assert.equal(pendingBump(changesets("server-minor.md")), "none");
  assert.equal(pendingBump(changesets("api-patch.md", "server-minor.md")), "patch");
  assert.equal(pendingBump(changesets("api-patch.md", "api-minor.md")), "minor");
  assert.equal(pendingBump([{ name: "empty.md", content: "---\n---\n\nNothing.\n" }]), "none");
  assert.equal(versionBump("0.1.0-next.0", "0.1.0"), "none");
  assert.equal(versionBump("0.1.0", "0.1.1"), "patch");
  assert.equal(versionBump("0.1.3", "0.2.0"), "minor");
  assert.equal(versionBump("0.9.0", "1.0.0"), "major");
  assert.equal(versionBump("0.2.0", "0.1.0"), "none");
});

/** Writes an npm tarball that holds `package/<path>` for each of `files`. */
const tarball = (directory, files) => {
  const root = join(directory, "contents");
  rmSync(root, { recursive: true, force: true });
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(join(root, "package", path, ".."), { recursive: true });
    writeFileSync(
      join(root, "package", path),
      path === "dist/contract.txt" ? value : JSON.stringify(value),
    );
  }
  const file = join(directory, "package.tgz");
  execFileSync("tar", ["-czf", file, "-C", root, "package"]);
  return file;
};

test("a tarball's document and catalog are read, and a missing one is null", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "api-compatibility-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const full = tarball(scratch, {
    "package.json": { version: "0.2.0" },
    "openapi.json": fixture("openapi.json"),
    "messages/en.json": fixture("en.json"),
  });
  const { status, ...files } = published();
  assert.equal(status, "published");
  assert.deepEqual(readTarball(full), files);
  const bare = tarball(scratch, { "package.json": { version: "0.1.0" } });
  assert.deepEqual(readTarball(bare), { version: "0.1.0", document: null, catalog: null });
});

test("the API tarball must ship the fingerprint of its own document and catalog", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "api-compatibility-test-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const files = generated();
  const packed = (contract) =>
    readTarball(
      tarball(scratch, {
        "openapi.json": files.document,
        "messages/en.json": files.catalog,
        "dist/contract.txt": contract,
      }),
      { verifyContract: true },
    );
  const fingerprint = contractFingerprint(files);
  packed(fingerprint);
  renameResponseField(files);
  assert.throws(() => packed(fingerprint), /dist\/contract\.txt doesn't match/u);
});

/** Serves `replies` by path, and HTTP 404 for any other path, until the test ends. */
const registryServer = async (t, replies) => {
  const server = createServer((request, response) => {
    const reply = replies.get(decodeURIComponent(request.url)) ?? { status: 404, body: "{}" };
    response.writeHead(reply.status);
    response.end(reply.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/`;
};

test("the latest published tarball is read from the registry, and an outage or a 404 throws", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "api-compatibility-registry-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const bytes = readFileSync(
    tarball(scratch, {
      "package.json": { version: "0.2.0" },
      "openapi.json": fixture("openapi.json"),
      "messages/en.json": fixture("en.json"),
    }),
  );
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const replies = new Map();
  const registry = await registryServer(t, replies);
  const packument = (digest) =>
    JSON.stringify({
      "dist-tags": { latest: "0.2.0" },
      versions: { "0.2.0": { dist: { tarball: `${registry}api-0.2.0.tgz`, integrity: digest } } },
    });
  const options = { registry, delays: [] };

  await assert.rejects(
    fetchPublished("@usine/api", options),
    (error) => error instanceof PackageNotFound && /HTTP 404/u.test(error.message),
  );
  replies.set("/api-0.2.0.tgz", { status: 200, body: bytes });
  replies.set("/@usine/api", { status: 200, body: packument(integrity) });
  assert.deepEqual(await fetchPublished("@usine/api", options), published());
  replies.set("/@usine/api", { status: 200, body: packument("sha512-AAAA") });
  await assert.rejects(fetchPublished("@usine/api", options), /doesn't match its integrity/u);
  replies.set("/@usine/api", { status: 503, body: "" });
  await assert.rejects(
    fetchPublished("@usine/api", { registry, delays: [0] }),
    RegistryUnreachable,
  );
  await assert.rejects(
    fetchPublished("@usine/api", {
      registry,
      delays: [],
      fetch: () => Promise.reject(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } })),
    }),
    (error) => error instanceof RegistryUnreachable && /ENOTFOUND/u.test(error.message),
  );
});

/** Runs `main` on the fixtures against `registry`, and returns its status and what it printed. */
const runMain = async (t, registry) => {
  const root = mkdtempSync(join(tmpdir(), "api-compatibility-main-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".changeset"));
  const printed = [];
  t.mock.method(console, "log", (line) => printed.push(line));
  t.mock.method(console, "error", (line) => printed.push(line));
  const status = await main({ root, registry, pack: () => generated(), delays: [] });
  t.mock.restoreAll();
  return { status, printed };
};

test("the check fails when the registry answers 404 for @usine/api, a registry fault", async (t) => {
  const registry = await registryServer(t, new Map());
  const { status, printed } = await runMain(t, registry);
  assert.equal(status, 1);
  assert.equal(printed.length, 1);
  assert.match(
    printed[0],
    /^::error::The registry http:\/\/127\.0\.0\.1:\d+\/ has no @usine\/api, which npm publishes, so the registry or its mirror is at fault/u,
  );
});

test("the check fails when the registry is unreachable", async (t) => {
  // Nothing listens on the port once the server closes.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const unreachable = `http://127.0.0.1:${server.address().port}/`;
  await new Promise((resolve) => server.close(resolve));
  const { status, printed } = await runMain(t, unreachable);
  assert.equal(status, 1);
  assert.equal(printed.length, 1);
  assert.match(
    printed[0],
    /^::error::The registry http:\/\/127\.0\.0\.1:\d+\/ is unreachable, .+ Run the job again\.$/u,
  );
});

test("the check passes on a contract that npm already has", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "api-compatibility-main-registry-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const bytes = readFileSync(
    tarball(scratch, {
      "package.json": { version: "0.2.0" },
      "openapi.json": fixture("openapi.json"),
      "messages/en.json": fixture("en.json"),
    }),
  );
  const replies = new Map([["/api-0.2.0.tgz", { status: 200, body: bytes }]]);
  const registry = await registryServer(t, replies);
  replies.set("/@usine/api", {
    status: 200,
    body: JSON.stringify({
      "dist-tags": { latest: "0.2.0" },
      versions: { "0.2.0": { dist: { tarball: `${registry}api-0.2.0.tgz` } } },
    }),
  });
  const { status, printed } = await runMain(t, registry);
  assert.equal(status, 0);
  assert.equal(printed.at(-1), "The contract is the one of @usine/api@0.2.0.");
});

test("CI runs the check after the build, on pull requests", () => {
  const workflow = parse(
    readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.static.steps;
  const build = steps.findIndex(({ run }) => run === "pnpm build");
  const check = steps.findIndex(({ run }) => run === "node scripts/ci/api-compatibility.mjs");
  assert.ok(build >= 0 && check > build);
  assert.equal(steps[check].if, undefined);
  assert.ok("pull_request" in workflow.on);
});

test("the contract follows the wire format across next builds, key order and documentation edits", () => {
  const first = generated(({ document }) => {
    document.info.version = "0.1.1-next.901.gcfdb0ee.1.1";
  });
  const next = generated(({ document, catalog }) => {
    document.info.version = "0.1.1-next.903.g7376d45.1.1";
    const run = document.components.schemas.RunView;
    run.properties = {
      state: { type: "string", description: "Current state" },
      id: { type: "string" },
    };
    document.paths["/api/runs/{runId}"].get.summary = "Read a run";
    catalog.messages["run.not_found"].data.properties.runId = { minLength: 1, type: "string" };
  });
  assert.match(contractFingerprint(first), /^[0-9a-f]{16}$/u);
  assert.equal(contractFingerprint(first), contractFingerprint(next));
});

test("changing a field, permission or catalog entry changes the contract before a package bump", () => {
  const original = contractFingerprint(generated());
  for (const change of [
    renameResponseField,
    removeCode,
    ({ document }) => {
      document.components.schemas.RunView.properties.title = { type: "string" };
    },
    ({ document }) => {
      document.paths["/api/runs/{runId}"].get["x-usine-permission"] = "operate";
    },
    ({ catalog }) => {
      catalog.messages["run.not_found"].data.$defs.RunId.minLength = 5;
    },
    ({ catalog }) => {
      catalog.messages["run.not_found"].message = "Unknown run {runId}.";
    },
  ])
    assert.notEqual(contractFingerprint(generated(change)), original);
});
