// HTTP request router for GitHub workflow_job webhooks and periodic VM reconciliation.
import { randomBytes } from "node:crypto";
import { createJwksCache, verifyGitHubSignature, verifyGoogleOidcToken } from "./auth.mjs";
import { parseRunnerLabel, vmNameForJob } from "./config.mjs";
import { isTrustedRun } from "./github.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const ACTIVE_VM_STATUSES = new Set(["PROVISIONING", "STAGING", "RUNNING"]);
const COMPLETED_JOB_CHECK_MIN_AGE_MS = 60 * 1000;

export const createJsonLogger =
  (writeLine = (line) => console.log(line)) =>
  (severity, message, fields = {}) => {
    writeLine(
      JSON.stringify({
        severity,
        message,
        timestamp: new Date().toISOString(),
        ...fields,
      }),
    );
  };

const readBody = (req, maxBytes = MAX_BODY_BYTES) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const error = new Error("Request body too large");
        error.status = 413;
        req.destroy();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
};

const vmMatchesJob = (vm, { runId, runAttempt, job, jobId }) => {
  const labels = vm.labels ?? {};
  if (jobId && labels["gh-job-id"] === String(jobId)) return true;
  return (
    labels["gh-run-id"] === String(runId) &&
    labels["gh-run-attempt"] === String(runAttempt) &&
    labels["gh-job"] === String(job)
  );
};

const parseTimestampMs = (value) => {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
};

export const createRequestHandler = ({
  config,
  github,
  gce,
  log = createJsonLogger(),
  fetchImpl = fetch,
  nowImpl = Date.now,
  randomSuffixImpl = () => randomBytes(3).toString("hex"),
  jwksCache = createJwksCache(),
}) => {
  const inFlightKeys = new Set();

  const provisionJob = async ({
    parsedLabel,
    jobId,
    runOverride = null,
    existingVms = null,
    useRandomSuffix = false,
    operationWaitMs = config.operationWaitMs,
  }) => {
    const { label, runId, runAttempt, job } = parsedLabel;
    const dedupeKey = `${runId}:${runAttempt}:${job}`;
    if (inFlightKeys.has(dedupeKey)) {
      log("INFO", "Skipping duplicate in-flight job provisioning", {
        runId,
        runAttempt,
        job,
        jobId,
      });
      return { action: "skipped", reason: "in_flight" };
    }
    inFlightKeys.add(dedupeKey);
    try {
      const [run, ghJob, vms] = await Promise.all([
        runOverride ? Promise.resolve(runOverride) : github.getWorkflowRun(runId),
        github.getWorkflowJob(jobId),
        existingVms ? Promise.resolve(existingVms) : gce.listRunnerVms(),
      ]);

      const trust = isTrustedRun(run, {
        repository: config.repository,
        workflowPath: config.workflowPath,
      });
      if (!trust.trusted) {
        log("WARNING", "Rejected untrusted workflow run", {
          runId,
          runAttempt,
          job,
          jobId,
          reason: trust.reason,
          event: run?.event,
          actor: run?.actor?.login,
          headRepo: run?.head_repository?.full_name,
        });
        return { action: "rejected", reason: trust.reason };
      }

      if (run.status === "completed" || ghJob?.status !== "queued") {
        log("INFO", "Skipping job that is no longer queued", {
          runId,
          runAttempt,
          job,
          jobId,
          runStatus: run.status,
          jobStatus: ghJob?.status,
        });
        return { action: "skipped", reason: "not_queued" };
      }

      const matchingVms = vms.filter((vm) => vmMatchesJob(vm, { runId, runAttempt, job, jobId }));
      const activeVm = matchingVms.find((vm) => ACTIVE_VM_STATUSES.has(vm.status));
      if (activeVm) {
        log("INFO", "Active VM already exists for job", {
          runId,
          runAttempt,
          job,
          jobId,
          vmName: activeVm.name,
          zone: activeVm.zone,
          status: activeVm.status,
        });
        return { action: "skipped", reason: "vm_exists", vmName: activeVm.name };
      }

      // If a terminated VM exists from a previous preemption, use a fresh name suffix.
      const needsSuffix = useRandomSuffix || matchingVms.length > 0;
      const vmName = vmNameForJob({
        runId,
        runAttempt,
        job,
        suffix: needsSuffix ? randomSuffixImpl() : "",
      });

      const jit = await github.generateJitConfig({ name: vmName, label });
      const createResult = await gce.createRunnerVm({
        vmName,
        job,
        repository: config.repository,
        runId,
        runAttempt,
        jobId,
        jitConfig: jit.encodedJitConfig,
        deadlineMs: nowImpl() + operationWaitMs,
      });

      if (createResult.status === "created" || createResult.status === "pending") {
        log("INFO", "Provisioned ephemeral Spot runner VM", {
          runId,
          runAttempt,
          job,
          jobId,
          vmName: createResult.vmName,
          zone: createResult.zone,
          machineType: createResult.machineType,
          outcome: createResult.status,
        });

        // Re-check job state to catch cancellations that raced with VM creation.
        if (createResult.status === "created") {
          try {
            const latestJob = await github.getWorkflowJob(jobId);
            if (latestJob?.status === "completed") {
              await gce.deleteVm({ zone: createResult.zone, name: createResult.vmName });
              log("INFO", "Deleted VM because job completed during creation", {
                runId,
                runAttempt,
                job,
                jobId,
                vmName: createResult.vmName,
                zone: createResult.zone,
              });
              return { action: "deleted_after_cancel", vmName: createResult.vmName };
            }
          } catch (error) {
            log("WARNING", "Post-create job status check failed", {
              runId,
              runAttempt,
              job,
              jobId,
              vmName: createResult.vmName,
              error: String(error?.message ?? error),
            });
          }
        }
        return {
          action: "provisioned",
          status: createResult.status,
          vmName: createResult.vmName,
          zone: createResult.zone,
          machineType: createResult.machineType,
        };
      }

      if (jit.runnerId) {
        try {
          await github.deleteRunner(jit.runnerId);
        } catch (error) {
          log("WARNING", "Failed to clean up unused JIT runner registration", {
            runId,
            runAttempt,
            job,
            jobId,
            runnerId: jit.runnerId,
            error: String(error?.message ?? error),
          });
        }
      }

      if (createResult.status === "already_exists") {
        log("INFO", "VM already existed in GCE; cleaned up duplicate JIT registration", {
          runId,
          runAttempt,
          job,
          jobId,
          vmName,
          zone: createResult.zone,
        });
        return { action: "skipped", reason: "already_exists", vmName };
      }

      log("WARNING", "Could not provision Spot runner VM synchronously", {
        runId,
        runAttempt,
        job,
        jobId,
        vmName,
        outcome: createResult.status,
        error: createResult.lastError,
      });
      return { action: "deferred", reason: createResult.status };
    } finally {
      inFlightKeys.delete(dedupeKey);
    }
  };

  const handleCompletedJob = async ({ parsedLabel, jobId }) => {
    const { runId, runAttempt, job } = parsedLabel;
    const vms = await gce.listRunnerVms();
    const matching = vms.filter((vm) => vmMatchesJob(vm, { runId, runAttempt, job, jobId }));
    const deleted = [];
    await Promise.all(
      matching.map(async (vm) => {
        try {
          const result = await gce.deleteVm({ zone: vm.zone, name: vm.name });
          if (result.deleted) {
            deleted.push({ name: vm.name, zone: vm.zone });
            log("INFO", "Deleted ephemeral runner VM on job completion", {
              runId,
              runAttempt,
              job,
              jobId,
              vmName: vm.name,
              zone: vm.zone,
            });
          }
        } catch (error) {
          log("ERROR", "Failed to delete runner VM on job completion", {
            runId,
            runAttempt,
            job,
            jobId,
            vmName: vm.name,
            zone: vm.zone,
            error: String(error?.message ?? error),
          });
        }
      }),
    );
    return { action: "completed", deleted };
  };

  const handleReconcile = async () => {
    const now = nowImpl();
    const staleThresholdMs = config.staleVmMinutes * 60 * 1000;
    const maxQueuedAgeMs = config.maxQueuedAgeMinutes * 60 * 1000;

    const vms = await gce.listRunnerVms();
    const reaped = [];
    const remainingVms = [];

    for (const vm of vms) {
      const createdAtMs = parseTimestampMs(vm.creationTimestamp);
      const ageMs = createdAtMs > 0 ? Math.max(0, now - createdAtMs) : 0;
      let reapReason = "";

      if (vm.status === "TERMINATED") {
        reapReason = "terminated";
      } else if (createdAtMs > 0 && ageMs > staleThresholdMs) {
        reapReason = "stale";
      } else if (
        ACTIVE_VM_STATUSES.has(vm.status) &&
        ageMs >= COMPLETED_JOB_CHECK_MIN_AGE_MS &&
        vm.labels?.["gh-job-id"]
      ) {
        try {
          const ghJob = await github.getWorkflowJob(vm.labels["gh-job-id"]);
          if (ghJob?.status === "completed") {
            reapReason = "job_completed";
          }
        } catch (error) {
          log("WARNING", "Could not inspect GitHub job during reconcile", {
            vmName: vm.name,
            zone: vm.zone,
            jobId: vm.labels["gh-job-id"],
            error: String(error?.message ?? error),
          });
        }
      }

      if (reapReason.length > 0) {
        try {
          const result = await gce.deleteVm({ zone: vm.zone, name: vm.name });
          if (result.deleted) {
            reaped.push({ name: vm.name, zone: vm.zone, reason: reapReason });
            log("INFO", "Reaped ephemeral runner VM", {
              vmName: vm.name,
              zone: vm.zone,
              status: vm.status,
              reason: reapReason,
            });
          }
        } catch (error) {
          log("ERROR", "Failed to reap runner VM", {
            vmName: vm.name,
            zone: vm.zone,
            reason: reapReason,
            error: String(error?.message ?? error),
          });
          remainingVms.push(vm);
        }
      } else {
        remainingVms.push(vm);
      }
    }

    // Reconcile any trusted queued jobs that lack an active VM (e.g., quota saturation or preemption).
    const provisioned = [];
    const skipped = [];
    const activeRuns = await github.listActiveRuns();
    let quotaExhausted = false;

    for (const run of activeRuns) {
      if (quotaExhausted) break;
      const trust = isTrustedRun(run, {
        repository: config.repository,
        workflowPath: config.workflowPath,
      });
      if (!trust.trusted) continue;

      const jobs = await github.listAttemptJobs(run.id, run.run_attempt ?? 1);
      for (const ghJob of jobs) {
        if (quotaExhausted) break;
        if (ghJob?.status !== "queued") continue;
        const parsedLabel = parseRunnerLabel(ghJob.labels);
        if (!parsedLabel) continue;
        if (
          parsedLabel.runId !== String(run.id) ||
          parsedLabel.runAttempt !== String(run.run_attempt ?? 1)
        ) {
          continue;
        }
        const queuedAtMs = parseTimestampMs(ghJob.created_at ?? run.updated_at);
        if (queuedAtMs > 0 && now - queuedAtMs > maxQueuedAgeMs) {
          skipped.push({ jobId: ghJob.id, job: parsedLabel.job, reason: "queued_too_long" });
          continue;
        }
        const alreadyActive = remainingVms.some(
          (vm) =>
            ACTIVE_VM_STATUSES.has(vm.status) &&
            vmMatchesJob(vm, {
              runId: parsedLabel.runId,
              runAttempt: parsedLabel.runAttempt,
              job: parsedLabel.job,
              jobId: ghJob.id,
            }),
        );
        if (alreadyActive) {
          skipped.push({ jobId: ghJob.id, job: parsedLabel.job, reason: "vm_exists" });
          continue;
        }
        const result = await provisionJob({
          parsedLabel,
          jobId: ghJob.id,
          runOverride: run,
          existingVms: remainingVms,
          useRandomSuffix: true,
          operationWaitMs: Math.max(config.operationWaitMs, 15_000),
        });
        if (result.action === "provisioned") {
          provisioned.push({
            jobId: ghJob.id,
            job: parsedLabel.job,
            vmName: result.vmName,
            zone: result.zone,
          });
          remainingVms.push({
            name: result.vmName,
            zone: result.zone,
            status: "PROVISIONING",
            labels: {
              "ci-runner": "true",
              "gh-run-id": parsedLabel.runId,
              "gh-run-attempt": parsedLabel.runAttempt,
              "gh-job": parsedLabel.job,
              "gh-job-id": String(ghJob.id),
            },
          });
        } else {
          skipped.push({ jobId: ghJob.id, job: parsedLabel.job, reason: result.reason });
          if (result.reason === "quota_exhausted") {
            quotaExhausted = true;
          }
        }
      }
    }

    return { ok: true, reaped, provisioned, skipped };
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/webhook") {
        const rawBody = await readBody(req);
        const signatureHeader = req.headers["x-hub-signature-256"];
        if (
          !verifyGitHubSignature({
            rawBody,
            signatureHeader,
            secret: config.webhookSecret,
          })
        ) {
          log("WARNING", "Rejected webhook with invalid signature", {
            delivery: req.headers["x-github-delivery"] ?? "",
          });
          sendJson(res, 401, { ok: false, error: "invalid_signature" });
          return;
        }

        const eventName = String(req.headers["x-github-event"] ?? "");
        if (eventName === "ping") {
          sendJson(res, 200, { ok: true, event: "ping" });
          return;
        }
        if (eventName !== "workflow_job") {
          sendJson(res, 200, { ok: true, ignored: "event" });
          return;
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString("utf8"));
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid_json" });
          return;
        }

        if (payload?.repository?.full_name !== config.repository) {
          sendJson(res, 200, { ok: true, ignored: "repository" });
          return;
        }

        const workflowJob = payload?.workflow_job;
        const parsedLabel = parseRunnerLabel(workflowJob?.labels);
        if (!parsedLabel) {
          sendJson(res, 200, { ok: true, ignored: "label" });
          return;
        }

        if (
          parsedLabel.runId !== String(workflowJob?.run_id ?? "") ||
          parsedLabel.runAttempt !== String(workflowJob?.run_attempt ?? "")
        ) {
          log("WARNING", "Rejected workflow_job with mismatched label run context", {
            delivery: req.headers["x-github-delivery"] ?? "",
            label: parsedLabel.label,
            runId: workflowJob?.run_id,
            runAttempt: workflowJob?.run_attempt,
            jobId: workflowJob?.id,
          });
          sendJson(res, 200, { ok: true, rejected: "label_context_mismatch" });
          return;
        }

        if (payload.action === "queued") {
          const result = await provisionJob({
            parsedLabel,
            jobId: workflowJob.id,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (payload.action === "completed") {
          const result = await handleCompletedJob({
            parsedLabel,
            jobId: workflowJob.id,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        sendJson(res, 200, { ok: true, ignored: "action" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/reconcile") {
        const host = String(req.headers.host ?? "").trim();
        const expectedAudience = config.reaperAudience || (host ? `https://${host}` : "");
        const auth = await verifyGoogleOidcToken({
          authHeader: req.headers.authorization,
          expectedEmail: config.reaperServiceAccount,
          expectedAudience,
          fetchImpl,
          jwksCache,
          nowMs: nowImpl(),
        });
        if (!auth.ok) {
          log("WARNING", "Rejected unauthorized reconcile request", { reason: auth.reason });
          sendJson(res, 401, { ok: false, error: auth.reason });
          return;
        }
        const summary = await handleReconcile();
        sendJson(res, 200, summary);
        return;
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      log("ERROR", "Unhandled error processing request", {
        method: req.method,
        path: url.pathname,
        status,
        error: String(error?.message ?? error),
      });
      if (!res.headersSent) {
        sendJson(res, status, {
          ok: false,
          error: status === 413 ? "body_too_large" : "internal_error",
        });
      }
    }
  };
};
