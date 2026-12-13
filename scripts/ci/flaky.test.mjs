import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { timingFixture } from "./timing-fixture.mjs";

test("nightly repeats tagged tests and reopens one issue per failed test or suite", async (t) => {
  const { cwd, pkg, run } = timingFixture(t);
  writeFileSync(
    join(pkg, "flow.test.mjs"),
    `
    import { appendFileSync, readFileSync } from "node:fs";
    import { beforeAll, it } from "vitest";
    appendFileSync("count", "x");
    const run = readFileSync("count", "utf8").length;
    beforeAll(() => {
      if (run === 4) throw new Error("server did not start");
    });
    it("flow moves", { tags: ["timing"] }, () => {
      if (run === 2) throw new Error("flow did not move");
    });
    it("untagged", () => { throw new Error("untagged test ran"); });
  `,
  );
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
if [ "$3" = build ]; then exit 0; fi
echo "$@" >> commands
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
cd packages/example
exec node_modules/.bin/vitest run "$@"
`,
    { mode: 0o755 },
  );
  const result = run("./flaky.mjs", "node");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const commands = readFileSync(join(cwd, "commands"), "utf8").trim().split("\n");
  assert.equal(commands.length, 5);
  for (const [index, command] of commands.entries()) {
    const number = index + 1;
    assert.ok(command.startsWith("turbo run test "));
    for (const flag of ["--force", "--only", "--continue=always", "--filter=example"])
      assert.ok(command.split(" ").includes(flag), command);
    const load = number <= 2 ? "idle" : `under load, ${availableParallelism()} workers`;
    assert.ok(result.stdout.includes(`Run ${number} of 5 (${load})`), result.stdout);
    const report = JSON.parse(readFileSync(join(pkg, `.turbo/timing-${number}.json`), "utf8"));
    const [suite] = report.testResults;
    assert.deepEqual(
      suite.assertionResults
        .filter((test) => test.status !== "skipped")
        .map((test) => test.fullName),
      number === 4 ? [] : ["flow moves"],
    );
    assert.equal(suite.status, number === 2 || number === 4 ? "failed" : "passed");
  }

  let label;
  const issues = [];
  const server = createServer(async (req, res) => {
    const route = `${req.method} ${req.url.replace("/repos/owner/repo/", "")}`;
    if (route === "GET labels/flaky-test") {
      if (!label) res.statusCode = 404;
      return res.end(JSON.stringify(label));
    }
    if (route === "POST labels") {
      label = await json(req);
      return res.end(JSON.stringify(label));
    }
    if (route === "GET issues?state=all&labels=flaky-test&per_page=100&page=1")
      return res.end(JSON.stringify(issues));
    if (route === "POST issues") {
      issues.push({ number: issues.length + 1, ...(await json(req)) });
      return res.end(JSON.stringify(issues.at(-1)));
    }
    const issue = issues.find(({ number }) => route === `PATCH issues/${number}`);
    if (issue) {
      Object.assign(issue, await json(req));
      return res.end(JSON.stringify(issue));
    }
    res.writeHead(400).end(route);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const report = (id) =>
    promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./flaky-issues.mjs", import.meta.url)), "node"],
      {
        cwd,
        env: {
          GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_RUN_ID: id,
          GITHUB_RUN_ATTEMPT: "1",
        },
      },
    );
  await report("100");
  assert.equal(label.name, "flaky-test");
  assert.equal(issues.length, 2);
  for (const issue of issues) issue.state = "closed";
  await report("101");
  await report("101");
  assert.equal(issues.length, 2);
  for (const issue of issues) {
    assert.equal(issue.state, "open");
    assert.deepEqual(issue.labels, ["flaky-test"]);
    const { body } = issue;
    assert.equal(body.match(/- Workflow /gu).length, 2);
    for (const id of ["100", "101"]) assert.ok(body.includes(`actions/runs/${id}/attempts/1`));
  }
  assert.ok(
    issues[0].body.includes("<!-- flaky-test: packages/example/flow.test.mjs › flow moves -->"),
  );
  assert.match(issues[0].body, /run 2 \(idle\)/u);
  assert.doesNotMatch(issues[0].body, /run [1345] /u);
  assert.ok(
    issues[1].body.includes("<!-- flaky-test: packages/example/flow.test.mjs › (suite) -->"),
  );
  assert.match(issues[1].body, /run 4 \(under load\)/u);
  assert.doesNotMatch(issues[1].body, /run [1235] /u);

  rmSync(join(pkg, ".turbo/timing-1.json"));
  await assert.rejects(report("102"), /Cannot read .*timing-1.json/u);
  for (const issue of issues) assert.ok(issue.body.includes("actions/runs/102/attempts/1"));
});
