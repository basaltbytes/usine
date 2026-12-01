import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createJwksCache, verifyGitHubSignature, verifyGoogleOidcToken } from "../auth.mjs";
import { machineTypesForJob, parseRunnerLabel, vmNameForJob } from "../config.mjs";
import {
  buildInstanceBody,
  createGceClient,
  renderExpectedEnv,
  renderStartupScript,
} from "../gce.mjs";
import { isTrustedRun } from "../github.mjs";
import { createRequestHandler } from "../handler.mjs";

const WEBHOOK_SECRET = "test-webhook-secret-value";
const REPOSITORY = "org/repo";
const WORKFLOW_PATH = ".github/workflows/ci.yml";

const signWebhook = (body, secret = WEBHOOK_SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const makeSignedJwt = ({ privateKey, kid, headerOverrides = {}, payload }) => {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid, ...headerOverrides }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${body}`, "utf8"),
    privateKey,
  ).toString("base64url");
  return `${header}.${body}.${signature}`;
};

const baseConfig = {
  port: 8080,
  repository: REPOSITORY,
  workflowPath: WORKFLOW_PATH,
  githubToken: "ghp_test_token",
  webhookSecret: WEBHOOK_SECRET,
  gcpProject: "test-project",
  gcpRegion: "europe-west1",
  gcpZones: ["europe-west1-b", "europe-west1-c", "europe-west1-d"],
  gcpNetwork: "ci-runners",
  gcpSubnet: "ci-runners-eu-west1",
  gcpRunnerImage: "usine-runner-test",
  reaperServiceAccount: "reaper@test-project.iam.gserviceaccount.com",
  reaperAudience: "https://webhook.example.test",
  staleVmMinutes: 25,
  maxQueuedAgeMinutes: 15,
  operationWaitMs: 7000,
  maxRunDurationSeconds: 1200,
};

const invokeHandler = async (handler, { method, path, headers = {}, body = "" }) => {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const req = Readable.from(body.length > 0 ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = path;
  req.headers = normalizedHeaders;

  let status = 200;
  let responseHeaders = {};
  const chunks = [];
  const res = {
    headersSent: false,
    writeHead(code, hdrs = {}) {
      status = code;
      responseHeaders = hdrs;
      res.headersSent = true;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
    },
  };

  await handler(req, res);
  const text = Buffer.concat(chunks).toString("utf8");
  return {
    status,
    headers: responseHeaders,
    json: () => JSON.parse(text),
    text,
  };
};

test("verifyGitHubSignature accepts valid HMAC-SHA256 and rejects tampered or malformed signatures", () => {
  const rawBody = Buffer.from(JSON.stringify({ hello: "world" }));
  const validSig = signWebhook(rawBody);
  assert.equal(
    verifyGitHubSignature({ rawBody, signatureHeader: validSig, secret: WEBHOOK_SECRET }),
    true,
  );
  assert.equal(
    verifyGitHubSignature({
      rawBody: Buffer.from(JSON.stringify({ hello: "tampered" })),
      signatureHeader: validSig,
      secret: WEBHOOK_SECRET,
    }),
    false,
  );
  assert.equal(
    verifyGitHubSignature({ rawBody, signatureHeader: "sha1=deadbeef", secret: WEBHOOK_SECRET }),
    false,
  );
  assert.equal(
    verifyGitHubSignature({ rawBody, signatureHeader: "", secret: WEBHOOK_SECRET }),
    false,
  );
  assert.equal(
    verifyGitHubSignature({ rawBody, signatureHeader: validSig, secret: "wrong-secret" }),
    false,
  );
});

test("verifyGoogleOidcToken validates RS256 signature, audience, issuer, expiry, and email", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "kid-1", use: "sig", alg: "RS256" };
  const nowMs = Date.parse("2026-12-01T12:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);
  const fetchImpl = async () =>
    new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const validToken = makeSignedJwt({
    privateKey,
    kid: "kid-1",
    payload: {
      iss: "https://accounts.google.com",
      aud: baseConfig.reaperAudience,
      email: baseConfig.reaperServiceAccount,
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    },
  });

  const ok = await verifyGoogleOidcToken({
    authHeader: `Bearer ${validToken}`,
    expectedEmail: baseConfig.reaperServiceAccount,
    expectedAudience: baseConfig.reaperAudience,
    fetchImpl,
    jwksCache: createJwksCache(),
    nowMs,
  });
  assert.equal(ok.ok, true);

  const wrongEmail = await verifyGoogleOidcToken({
    authHeader: `Bearer ${makeSignedJwt({
      privateKey,
      kid: "kid-1",
      payload: {
        iss: "https://accounts.google.com",
        aud: baseConfig.reaperAudience,
        email: "attacker@example.com",
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
    })}`,
    expectedEmail: baseConfig.reaperServiceAccount,
    expectedAudience: baseConfig.reaperAudience,
    fetchImpl,
    jwksCache: createJwksCache(),
    nowMs,
  });
  assert.equal(wrongEmail.ok, false);
  assert.equal(wrongEmail.reason, "unauthorized_principal");

  const expired = await verifyGoogleOidcToken({
    authHeader: `Bearer ${makeSignedJwt({
      privateKey,
      kid: "kid-1",
      payload: {
        iss: "https://accounts.google.com",
        aud: baseConfig.reaperAudience,
        email: baseConfig.reaperServiceAccount,
        email_verified: true,
        iat: nowSec - 600,
        exp: nowSec - 1,
      },
    })}`,
    expectedEmail: baseConfig.reaperServiceAccount,
    expectedAudience: baseConfig.reaperAudience,
    fetchImpl,
    jwksCache: createJwksCache(),
    nowMs,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "token_expired");
});

test("isTrustedRun allows push to main, workflow_dispatch, and same-repo PRs while blocking forks and dependabot", () => {
  const scope = { repository: REPOSITORY, workflowPath: WORKFLOW_PATH };
  const baseRun = {
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
    path: WORKFLOW_PATH,
    actor: { login: "alice" },
    triggering_actor: { login: "alice" },
  };

  assert.equal(
    isTrustedRun({ ...baseRun, event: "push", head_branch: "main" }, scope).trusted,
    true,
  );
  assert.equal(
    isTrustedRun({ ...baseRun, event: "push", head_branch: "feature" }, scope).trusted,
    false,
  );
  assert.equal(
    isTrustedRun({ ...baseRun, event: "workflow_dispatch", head_branch: "main" }, scope).trusted,
    true,
  );
  assert.equal(
    isTrustedRun({ ...baseRun, event: "pull_request", head_branch: "feat/x" }, scope).trusted,
    true,
  );
  assert.equal(
    isTrustedRun(
      { ...baseRun, event: "pull_request", head_repository: { full_name: "fork/repo" } },
      scope,
    ).trusted,
    false,
  );
  assert.equal(
    isTrustedRun({ ...baseRun, event: "pull_request", head_repository: null }, scope).trusted,
    false,
  );
  assert.equal(
    isTrustedRun({ ...baseRun, event: "pull_request", actor: { login: "dependabot[bot]" } }, scope)
      .trusted,
    false,
  );
  assert.equal(
    isTrustedRun(
      { ...baseRun, event: "pull_request", triggering_actor: { login: "dependabot[bot]" } },
      scope,
    ).trusted,
    false,
  );
  assert.equal(isTrustedRun({ ...baseRun, event: "pull_request_target" }, scope).trusted, false);
  assert.equal(
    isTrustedRun(
      { ...baseRun, event: "push", head_branch: "main", path: ".github/workflows/other.yml" },
      scope,
    ).trusted,
    false,
  );
});

test("parseRunnerLabel and machineTypesForJob enforce job allowlist and machine type preferences", () => {
  assert.deepEqual(parseRunnerLabel(["ci-12345-2-executor"]), {
    label: "ci-12345-2-executor",
    runId: "12345",
    runAttempt: "2",
    job: "executor",
  });
  assert.equal(parseRunnerLabel(["ubuntu-latest"]), null);
  assert.equal(parseRunnerLabel(["ci-12345-2-unknown"]), null);
  assert.deepEqual(machineTypesForJob("static"), [
    "c2d-standard-8",
    "c3-standard-8",
    "n2-standard-8",
  ]);
  assert.deepEqual(machineTypesForJob("rest"), [
    "c2d-standard-8",
    "c3-standard-8",
    "n2-standard-8",
  ]);
  for (const job of ["web", "server", "engine", "executor"]) {
    assert.deepEqual(machineTypesForJob(job), ["c3-standard-8", "c2d-standard-8", "n2-standard-8"]);
  }
  assert.equal(vmNameForJob({ runId: "123", runAttempt: "1", job: "web" }), "ci-123-1-web");
  assert.equal(
    vmNameForJob({ runId: "123", runAttempt: "1", job: "web", suffix: "abc123" }),
    "ci-123-1-web-abc123",
  );
});

test("buildInstanceBody preserves all Spot VM isolation, duration, network, and hook constraints", () => {
  const startupScript = renderStartupScript();
  const expectedEnv = renderExpectedEnv({
    repository: REPOSITORY,
    runId: "42",
    runAttempt: "1",
  });
  const body = buildInstanceBody({
    project: "test-project",
    region: "europe-west1",
    zone: "europe-west1-b",
    machineType: "c3-standard-8",
    runnerImage: "usine-runner-test",
    network: "ci-runners",
    subnet: "ci-runners-eu-west1",
    vmName: "ci-42-1-web",
    labels: {
      "ci-runner": "true",
      "gh-run-id": "42",
      "gh-run-attempt": "1",
      "gh-job": "web",
      "gh-job-id": "999",
    },
    jitConfig: "encoded-jit",
    expectedEnv,
    startupScript,
    maxRunDurationSeconds: 1200,
  });

  assert.deepEqual(body.serviceAccounts, []);
  assert.equal(body.scheduling.provisioningModel, "SPOT");
  assert.equal(body.scheduling.instanceTerminationAction, "DELETE");
  assert.equal(body.scheduling.maxRunDuration.seconds, "1200");
  assert.equal(body.scheduling.automaticRestart, false);
  assert.equal(body.scheduling.onHostMaintenance, "TERMINATE");
  assert.equal(
    body.networkInterfaces[0].network,
    "projects/test-project/global/networks/ci-runners",
  );
  assert.equal(
    body.networkInterfaces[0].subnetwork,
    "projects/test-project/regions/europe-west1/subnetworks/ci-runners-eu-west1",
  );
  assert.equal(body.disks[0].initializeParams.diskSizeGb, "40");
  assert.equal(
    body.disks[0].initializeParams.diskType,
    "zones/europe-west1-b/diskTypes/pd-balanced",
  );
  assert.deepEqual(body.tags.items, ["ci-runner"]);

  const meta = new Map(body.metadata.items.map(({ key, value }) => [key, value]));
  assert.equal(meta.get("block-project-ssh-keys"), "true");
  assert.equal(meta.get("enable-oslogin"), "false");
  assert.equal(meta.get("jit-config"), "encoded-jit");
  assert.match(meta.get("expected-env"), /EXPECTED_REPOSITORY=org\/repo/u);
  assert.match(meta.get("expected-env"), /EXPECTED_RUN_ID=42/u);
  assert.match(meta.get("expected-env"), /EXPECTED_RUN_ATTEMPT=1/u);
  assert.ok(
    meta
      .get("startup-script")
      .includes("ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/actions-runner/hooks/job-started.sh"),
  );
  assert.ok(meta.get("startup-script").includes("trap 'poweroff' EXIT"));
});

test("createGceClient falls back across machine types on quota errors and zones on stockouts", async () => {
  const attempts = [];
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes("metadata.google.internal")) {
      return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), {
        status: 200,
      });
    }
    if (options.method === "POST" && String(url).endsWith("/instances")) {
      const body = JSON.parse(options.body);
      const zone = String(url).match(/\/zones\/([^/]+)\/instances$/u)[1];
      const machineType = body.machineType.split("/").at(-1);
      attempts.push(`${machineType}:${zone}`);
      if (machineType === "c3-standard-8") {
        return new Response(
          JSON.stringify({
            error: {
              errors: [{ code: "QUOTA_EXCEEDED", message: "Quota 'C3_CPUS' exceeded." }],
            },
          }),
          { status: 403 },
        );
      }
      if (machineType === "c2d-standard-8" && zone === "europe-west1-b") {
        return new Response(JSON.stringify({ name: "op-stockout" }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: "op-ok" }), { status: 200 });
    }
    if (String(url).endsWith("/operations/op-stockout")) {
      return new Response(
        JSON.stringify({
          status: "DONE",
          error: {
            errors: [{ code: "ZONE_RESOURCE_POOL_EXHAUSTED", message: "Stockout" }],
          },
        }),
        { status: 200 },
      );
    }
    if (String(url).endsWith("/operations/op-ok")) {
      return new Response(JSON.stringify({ status: "DONE" }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const gce = createGceClient({
    project: "test-project",
    region: "europe-west1",
    zones: ["europe-west1-b", "europe-west1-c", "europe-west1-d"],
    network: "ci-runners",
    subnet: "ci-runners-eu-west1",
    runnerImage: "usine-runner-test",
    fetchImpl,
    sleepImpl: async () => {},
  });

  const result = await gce.createRunnerVm({
    vmName: "ci-100-1-web",
    job: "web",
    repository: REPOSITORY,
    runId: "100",
    runAttempt: "1",
    jobId: "555",
    jitConfig: "jit",
    deadlineMs: Date.now() + 10_000,
  });

  assert.equal(result.status, "created");
  assert.equal(result.machineType, "c2d-standard-8");
  assert.equal(result.zone, "europe-west1-c");
  // Skips remaining c3 zones on C3_CPUS quota error, then moves from -b stockout to -c.
  assert.deepEqual(attempts, [
    "c3-standard-8:europe-west1-b",
    "c2d-standard-8:europe-west1-b",
    "c2d-standard-8:europe-west1-c",
  ]);
});

test("webhook handler provisions trusted queued jobs, rejects untrusted/mismatched jobs, and deletes on completion", async () => {
  const created = [];
  const deleted = [];
  const deletedRunners = [];
  let vms = [];

  const runs = new Map([
    [
      "100",
      {
        id: 100,
        run_attempt: 1,
        status: "queued",
        event: "pull_request",
        head_branch: "feat/test",
        path: WORKFLOW_PATH,
        repository: { full_name: REPOSITORY },
        head_repository: { full_name: REPOSITORY },
        actor: { login: "alice" },
        triggering_actor: { login: "alice" },
      },
    ],
    [
      "200",
      {
        id: 200,
        run_attempt: 1,
        status: "queued",
        event: "pull_request",
        head_branch: "fork-branch",
        path: WORKFLOW_PATH,
        repository: { full_name: REPOSITORY },
        head_repository: { full_name: "external/repo" },
        actor: { login: "outsider" },
        triggering_actor: { login: "outsider" },
      },
    ],
  ]);

  const github = {
    getWorkflowRun: async (runId) => runs.get(String(runId)),
    getWorkflowJob: async (jobId) => ({ id: Number(jobId), status: "queued" }),
    generateJitConfig: async ({ name, label }) => ({
      encodedJitConfig: `jit:${name}:${label}`,
      runnerId: 77,
    }),
    deleteRunner: async (runnerId) => {
      deletedRunners.push(runnerId);
    },
    listActiveRuns: async () => [],
    listAttemptJobs: async () => [],
  };

  const gce = {
    listRunnerVms: async () => vms,
    createRunnerVm: async (params) => {
      created.push(params);
      vms.push({
        name: params.vmName,
        zone: "europe-west1-b",
        status: "RUNNING",
        creationTimestamp: "2026-12-01T12:00:00Z",
        labels: {
          "ci-runner": "true",
          "gh-run-id": String(params.runId),
          "gh-run-attempt": String(params.runAttempt),
          "gh-job": params.job,
          "gh-job-id": String(params.jobId),
        },
      });
      return {
        status: "created",
        zone: "europe-west1-b",
        machineType: "c2d-standard-8",
        vmName: params.vmName,
      };
    },
    deleteVm: async ({ zone, name }) => {
      deleted.push({ zone, name });
      vms = vms.filter((vm) => vm.name !== name);
      return { deleted: true, notFound: false };
    },
  };

  const handler = createRequestHandler({ config: baseConfig, github, gce, log: () => {} });

  // 1. Invalid signature is rejected with 401.
  const badSig = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": "sha256=" + "0".repeat(64),
    },
    body: "{}",
  });
  assert.equal(badSig.status, 401);

  // 2. Spoofed label with mismatched run_id is rejected without touching GCE.
  const spoofBody = JSON.stringify({
    action: "queued",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 501,
      run_id: 200,
      run_attempt: 1,
      labels: ["ci-100-1-static"],
    },
  });
  const spoofRes = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(spoofBody),
    },
    body: spoofBody,
  });
  assert.equal(spoofRes.status, 200);
  assert.equal(spoofRes.json().rejected, "label_context_mismatch");
  assert.equal(created.length, 0);

  // 3. Fork PR is rejected authoritatively via GitHub run API.
  const forkBody = JSON.stringify({
    action: "queued",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 502,
      run_id: 200,
      run_attempt: 1,
      labels: ["ci-200-1-static"],
    },
  });
  const forkRes = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(forkBody),
    },
    body: forkBody,
  });
  assert.equal(forkRes.status, 200);
  assert.equal(forkRes.json().action, "rejected");
  assert.equal(created.length, 0);

  // 4. Trusted same-repo PR provisions a Spot VM.
  const trustedBody = JSON.stringify({
    action: "queued",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 503,
      run_id: 100,
      run_attempt: 1,
      labels: ["ci-100-1-static"],
    },
  });
  const trustedRes = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(trustedBody),
    },
    body: trustedBody,
  });
  assert.equal(trustedRes.status, 200);
  assert.equal(trustedRes.json().action, "provisioned");
  assert.equal(created.length, 1);
  assert.equal(created[0].vmName, "ci-100-1-static");

  // 5. Duplicate queued delivery is idempotent.
  const dupRes = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(trustedBody),
    },
    body: trustedBody,
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json().action, "skipped");
  assert.equal(created.length, 1);

  // 6. workflow_job.completed deletes the VM.
  const completedBody = JSON.stringify({
    action: "completed",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 503,
      run_id: 100,
      run_attempt: 1,
      labels: ["ci-100-1-static"],
    },
  });
  const completedRes = await invokeHandler(handler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(completedBody),
    },
    body: completedBody,
  });
  assert.equal(completedRes.status, 200);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].name, "ci-100-1-static");
  assert.equal(deletedRunners.length, 0);
});

test("reconcile endpoint requires OIDC auth, reaps terminated/stale/completed VMs, and provisions stranded queued jobs", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "kid-reconcile",
    use: "sig",
    alg: "RS256",
  };
  const nowMs = Date.parse("2026-12-01T12:30:00Z");
  const nowSec = Math.floor(nowMs / 1000);

  const deleted = [];
  const created = [];
  const vms = [
    {
      name: "ci-10-1-web",
      zone: "europe-west1-b",
      status: "TERMINATED",
      creationTimestamp: "2026-12-01T12:28:00Z",
      labels: { "ci-runner": "true", "gh-job-id": "101" },
    },
    {
      name: "ci-11-1-server",
      zone: "europe-west1-c",
      status: "RUNNING",
      creationTimestamp: "2026-12-01T12:00:00Z", // 30m old > 25m threshold
      labels: { "ci-runner": "true", "gh-job-id": "102" },
    },
    {
      name: "ci-12-1-engine",
      zone: "europe-west1-d",
      status: "RUNNING",
      creationTimestamp: "2026-12-01T12:25:00Z", // 5m old, job completed
      labels: { "ci-runner": "true", "gh-job-id": "103" },
    },
    {
      name: "ci-13-1-rest",
      zone: "europe-west1-b",
      status: "RUNNING",
      creationTimestamp: "2026-12-01T12:29:30Z", // 30s old, active
      labels: {
        "ci-runner": "true",
        "gh-run-id": "300",
        "gh-run-attempt": "1",
        "gh-job": "rest",
        "gh-job-id": "301",
      },
    },
  ];

  const github = {
    getWorkflowRun: async () => null,
    getWorkflowJob: async (jobId) => {
      if (String(jobId) === "103") return { id: 103, status: "completed" };
      return { id: Number(jobId), status: "queued" };
    },
    listActiveRuns: async () => [
      {
        id: 300,
        run_attempt: 1,
        status: "in_progress",
        event: "push",
        head_branch: "main",
        path: WORKFLOW_PATH,
        repository: { full_name: REPOSITORY },
        head_repository: { full_name: REPOSITORY },
        actor: { login: "alice" },
        triggering_actor: { login: "alice" },
        updated_at: "2026-12-01T12:28:00Z",
      },
    ],
    listAttemptJobs: async () => [
      {
        id: 301,
        status: "queued",
        labels: ["ci-300-1-rest"],
        created_at: "2026-12-01T12:28:00Z",
      },
      {
        id: 302,
        status: "queued",
        labels: ["ci-300-1-executor"],
        created_at: "2026-12-01T12:28:00Z",
      },
    ],
    generateJitConfig: async ({ name }) => ({ encodedJitConfig: `jit:${name}`, runnerId: 88 }),
    deleteRunner: async () => {},
  };

  const gce = {
    listRunnerVms: async () => vms,
    deleteVm: async ({ zone, name }) => {
      deleted.push({ zone, name });
      return { deleted: true, notFound: false };
    },
    createRunnerVm: async (params) => {
      created.push(params);
      return {
        status: "created",
        zone: "europe-west1-b",
        machineType: "c3-standard-8",
        vmName: params.vmName,
      };
    },
  };

  const oidcFetchImpl = async () =>
    new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const handler = createRequestHandler({
    config: baseConfig,
    github,
    gce,
    log: () => {},
    fetchImpl: oidcFetchImpl,
    nowImpl: () => nowMs,
    randomSuffixImpl: () => "a1b2c3",
  });

  // Unauthenticated reconcile is rejected.
  const unauth = await invokeHandler(handler, { method: "POST", path: "/reconcile" });
  assert.equal(unauth.status, 401);

  const token = makeSignedJwt({
    privateKey,
    kid: "kid-reconcile",
    payload: {
      iss: "https://accounts.google.com",
      aud: baseConfig.reaperAudience,
      email: baseConfig.reaperServiceAccount,
      email_verified: true,
      iat: nowSec - 5,
      exp: nowSec + 300,
    },
  });
  const res = await invokeHandler(handler, {
    method: "POST",
    path: "/reconcile",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = res.json();
  assert.deepEqual(
    body.reaped.map((entry) => `${entry.name}:${entry.reason}`),
    ["ci-10-1-web:terminated", "ci-11-1-server:stale", "ci-12-1-engine:job_completed"],
  );
  assert.equal(deleted.length, 3);
  // Job 301 already has active VM ci-13-1-rest; job 302 gets provisioned.
  assert.equal(created.length, 1);
  assert.equal(created[0].vmName, "ci-300-1-executor-a1b2c3");
});

test("webhook handler deletes VM if job completes mid-boot and cleans up JIT runner if GCE fails", async () => {
  const deletedVms = [];
  const deletedRunners = [];
  let jobCalls = 0;

  const trustedRun = {
    id: 400,
    run_attempt: 1,
    status: "in_progress",
    event: "push",
    head_branch: "main",
    path: WORKFLOW_PATH,
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
    actor: { login: "alice" },
    triggering_actor: { login: "alice" },
  };

  // Case 1: Job cancels while VM is being created -> VM deleted immediately.
  const cancelHandler = createRequestHandler({
    config: baseConfig,
    github: {
      getWorkflowRun: async () => trustedRun,
      getWorkflowJob: async () => {
        jobCalls += 1;
        return { id: 601, status: jobCalls === 1 ? "queued" : "completed" };
      },
      generateJitConfig: async () => ({ encodedJitConfig: "jit", runnerId: 91 }),
      deleteRunner: async (id) => deletedRunners.push(id),
    },
    gce: {
      listRunnerVms: async () => [],
      createRunnerVm: async ({ vmName }) => ({
        status: "created",
        zone: "europe-west1-b",
        machineType: "c3-standard-8",
        vmName,
      }),
      deleteVm: async (vm) => {
        deletedVms.push(vm);
        return { deleted: true, notFound: false };
      },
    },
    log: () => {},
  });

  const cancelBody = JSON.stringify({
    action: "queued",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 601,
      run_id: 400,
      run_attempt: 1,
      labels: ["ci-400-1-web"],
    },
  });
  const cancelRes = await invokeHandler(cancelHandler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(cancelBody),
    },
    body: cancelBody,
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json().action, "deleted_after_cancel");
  assert.deepEqual(deletedVms, [{ zone: "europe-west1-b", name: "ci-400-1-web" }]);

  // Case 2: GCE fails with global CPU quota -> JIT runner is cleaned up.
  const quotaHandler = createRequestHandler({
    config: baseConfig,
    github: {
      getWorkflowRun: async () => trustedRun,
      getWorkflowJob: async () => ({ id: 602, status: "queued" }),
      generateJitConfig: async () => ({ encodedJitConfig: "jit", runnerId: 92 }),
      deleteRunner: async (id) => deletedRunners.push(id),
    },
    gce: {
      listRunnerVms: async () => [],
      createRunnerVm: async () => ({
        status: "quota_exhausted",
        lastError: "Quota 'CPUS_ALL_REGIONS' exceeded.",
      }),
      deleteVm: async () => ({ deleted: false, notFound: true }),
    },
    log: () => {},
  });

  const quotaBody = JSON.stringify({
    action: "queued",
    repository: { full_name: REPOSITORY },
    workflow_job: {
      id: 602,
      run_id: 400,
      run_attempt: 1,
      labels: ["ci-400-1-server"],
    },
  });
  const quotaRes = await invokeHandler(quotaHandler, {
    method: "POST",
    path: "/webhook",
    headers: {
      "x-github-event": "workflow_job",
      "x-hub-signature-256": signWebhook(quotaBody),
    },
    body: quotaBody,
  });
  assert.equal(quotaRes.status, 200);
  assert.equal(quotaRes.json().action, "deferred");
  assert.equal(quotaRes.json().reason, "quota_exhausted");
  assert.deepEqual(deletedRunners, [92]);
});
