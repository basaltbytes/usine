import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("two nightly reports create the label and update one issue for the failing test", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "flaky-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["packages", "tooling", "apps/web/.turbo"])
    mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(
    join(cwd, "apps/web/package.json"),
    JSON.stringify({ scripts: { test: "vitest run" } }),
  );
  for (let run = 1; run <= 5; run++) {
    const suite = {
      name: join(cwd, "apps/web/flow.browser.test.tsx"),
      assertionResults: [
        {
          fullName: "flow moves",
          status: run === 2 || run === 4 ? "failed" : "passed",
          failureMessages: [],
        },
        { fullName: "flow loads", status: "passed" },
      ],
    };
    writeFileSync(
      join(cwd, `apps/web/.turbo/timing-${run}.json`),
      JSON.stringify({ testResults: [suite] }),
    );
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
      issues.push({ number: 42, ...(await json(req)) });
      return res.end(JSON.stringify(issues.at(-1)));
    }
    if (route === "PATCH issues/42") {
      Object.assign(issues[0], await json(req));
      return res.end(JSON.stringify(issues[0]));
    }
    res.writeHead(400).end(route);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  for (const id of ["100", "101"]) {
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./flaky-issues.mjs", import.meta.url)), "web"],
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
  }
  assert.equal(label.name, "flaky-test");
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].labels, ["flaky-test"]);
  const { body } = issues[0];
  assert.ok(body.includes("<!-- flaky-test: apps/web/flow.browser.test.tsx › flow moves -->"));
  assert.match(body, /run 2 \(idle\).*actions\/runs\/100\/attempts\/1/u);
  assert.match(body, /run 4 \(under load\).*actions\/runs\/101\/attempts\/1/u);
  assert.doesNotMatch(body, /run [135] /u);
});
