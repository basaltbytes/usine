import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const hookPath = fileURLToPath(new URL("../job-started-hook.sh", import.meta.url));
const bakePath = fileURLToPath(new URL("../bake-image.sh", import.meta.url));

const runHook = ({ expected, env, eventPayload }) => {
  const dir = mkdtempSync(join(tmpdir(), "usine-runner-hook-test-"));
  try {
    const expectedFile = join(dir, "expected.env");
    writeFileSync(expectedFile, expected);
    let eventPath = "";
    if (eventPayload !== undefined) {
      eventPath = join(dir, "event.json");
      writeFileSync(eventPath, JSON.stringify(eventPayload));
    }
    return spawnSync("bash", [hookPath], {
      env: {
        PATH: process.env.PATH,
        USINE_RUNNER_EXPECTED_ENV: expectedFile,
        GITHUB_EVENT_PATH: eventPath,
        ...env,
      },
      encoding: "utf8",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const baseExpected = [
  "EXPECTED_REPOSITORY=org/repo",
  "EXPECTED_RUN_ID=12345",
  "EXPECTED_RUN_ATTEMPT=2",
].join("\n");

test("job-started hook allows matching push and same-repo pull_request jobs", () => {
  const push = runHook({
    expected: baseExpected,
    env: {
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_RUN_ID: "12345",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_EVENT_NAME: "push",
    },
  });
  assert.equal(push.status, 0, push.stderr);

  const pr = runHook({
    expected: baseExpected,
    env: {
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_RUN_ID: "12345",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_EVENT_NAME: "pull_request",
    },
    eventPayload: { pull_request: { head: { repo: { full_name: "org/repo" } } } },
  });
  assert.equal(pr.status, 0, pr.stderr);
});

test("job-started hook rejects mismatched run ID, attempt, repository, or head repository", () => {
  const cases = [
    {
      name: "wrong run id",
      env: {
        GITHUB_REPOSITORY: "org/repo",
        GITHUB_RUN_ID: "99999",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_EVENT_NAME: "push",
      },
    },
    {
      name: "wrong attempt",
      env: {
        GITHUB_REPOSITORY: "org/repo",
        GITHUB_RUN_ID: "12345",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_EVENT_NAME: "push",
      },
    },
    {
      name: "wrong repository",
      env: {
        GITHUB_REPOSITORY: "other/repo",
        GITHUB_RUN_ID: "12345",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_EVENT_NAME: "push",
      },
    },
    {
      name: "external pull_request head repo",
      env: {
        GITHUB_REPOSITORY: "org/repo",
        GITHUB_RUN_ID: "12345",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_EVENT_NAME: "pull_request",
      },
      eventPayload: { pull_request: { head: { repo: { full_name: "external/repo" } } } },
    },
    {
      name: "missing pull_request payload",
      env: {
        GITHUB_REPOSITORY: "org/repo",
        GITHUB_RUN_ID: "12345",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_EVENT_NAME: "pull_request",
      },
    },
  ];
  for (const scenario of cases) {
    const result = runHook({
      expected: baseExpected,
      env: scenario.env,
      eventPayload: scenario.eventPayload,
    });
    assert.notEqual(result.status, 0, `${scenario.name} should be rejected`);
  }
});

test("bake-image.sh pins the same Playwright image as ci.yml", () => {
  const ciText = readFileSync(
    new URL("../../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const bakeText = readFileSync(bakePath, "utf8");
  const ciImage = ciText.match(/mcr\.microsoft\.com\/playwright:[^\s]+/u)?.[0];
  assert.ok(ciImage, "ci.yml must pin a Playwright image");
  assert.ok(bakeText.includes(ciImage), `bake-image.sh must pre-pull ${ciImage}`);
});
