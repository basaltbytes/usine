import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanupFilter,
  createArguments,
  isQuotaError,
  legs,
  machineTypes,
  provisionLeg,
  vmName,
} from "./gcp-runners.mjs";

const quota =
  "ERROR: (gcloud.compute.instances.create) Could not fetch resource:\n - Quota 'C3_CPUS' exceeded.  Limit: 24.0 in region europe-west1.";

/** Runs provisionLeg with `results` as the successive createVm results, and records the calls. */
const provision = async ({ leg = "web", results = [], jit = async () => {} }) => {
  const calls = [];
  const logs = [];
  const label = await provisionLeg({
    leg,
    vm: vmName({ runId: "7", attempt: "2", leg }),
    generateJitConfig: jit,
    createVm: async (placement) => {
      calls.push(placement);
      return results[calls.length - 1] ?? { ok: false, stderr: "ZONE_RESOURCE_POOL_EXHAUSTED" };
    },
    log: (line) => logs.push(line),
  });
  return { label, calls, logs };
};

test("a runner's label names its run attempt, so a re-run can't reuse a consumed runner", () => {
  assert.equal(vmName({ runId: "46498401431", attempt: "3", leg: "web" }), "ci-46498401431-3-web");
});

test("the VM of a leg is the first placement GCP accepts", async () => {
  const { label, calls } = await provision({
    results: [
      { ok: false, stderr: "ZONE_RESOURCE_POOL_EXHAUSTED" },
      { ok: true, stderr: "" },
    ],
  });
  assert.equal(label, "ci-7-2-web");
  assert.deepEqual(calls, [
    { machineType: "c3-standard-8", zone: "europe-west1-b" },
    { machineType: "c3-standard-8", zone: "europe-west1-c" },
  ]);
});

test("a quota error skips the machine type's other zones", async () => {
  const { label, calls } = await provision({
    leg: "static",
    results: [
      { ok: false, stderr: quota },
      { ok: true, stderr: "" },
    ],
  });
  assert.equal(label, "ci-7-2-static");
  assert.deepEqual(calls, [
    { machineType: "c2d-standard-8", zone: "europe-west1-b" },
    { machineType: "c3-standard-8", zone: "europe-west1-b" },
  ]);
});

test("a leg without capacity anywhere gets no label after trying every placement", async () => {
  const { label, calls, logs } = await provision({});
  assert.equal(label, undefined);
  assert.equal(calls.length, 9);
  assert.match(logs.at(-1), /^::warning::web: no Spot VM/u);
});

test("a leg whose JIT configuration fails gets no label and creates no VM", async () => {
  const { label, calls, logs } = await provision({
    jit: async () => {
      throw new Error("GitHub answered 403");
    },
  });
  assert.equal(label, undefined);
  assert.deepEqual(calls, []);
  assert.match(logs[0], /^::warning::web: no JIT runner configuration \(GitHub answered 403\)/u);
});

test("quota errors are told apart from other create errors", () => {
  assert.ok(isQuotaError(quota));
  assert.ok(isQuotaError("QUOTA_EXCEEDED"));
  assert.ok(!isQuotaError("ZONE_RESOURCE_POOL_EXHAUSTED: no Spot capacity"));
});

test("every leg has a machine type list", () => {
  for (const leg of legs) assert.equal(machineTypes(leg).length, 3);
});

test("a runner VM is a Spot VM without a service account that GCP deletes after 20 minutes", () => {
  const args = createArguments({
    vm: "ci-7-2-web",
    project: "usine-ci",
    zone: "europe-west1-b",
    machineType: "c3-standard-8",
    leg: "web",
    runId: "7",
    attempt: "2",
    files: { jit: "/tmp/web.jit", startup: "/repo/startup.sh" },
  });
  for (const flag of [
    "--provisioning-model=SPOT",
    "--max-run-duration=20m",
    "--instance-termination-action=DELETE",
    "--no-service-account",
    "--no-scopes",
    "--labels=gh-run-id=7,gh-run-attempt=2,gh-job=web",
    "--metadata-from-file=jit-config=/tmp/web.jit,startup-script=/repo/startup.sh",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(!args.some((arg) => arg.startsWith("--service-account")));
});

test("cleanup matches its own run attempt's VMs only", () => {
  assert.equal(
    cleanupFilter({ runId: "7", attempt: "2" }),
    "labels.gh-run-id=7 AND labels.gh-run-attempt=2",
  );
});
