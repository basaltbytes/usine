// HTTP request router for GitHub workflow_job webhooks and periodic VM reconciliation.
import { randomBytes } from "node:crypto";
import { createJwksCache, verifyGitHubSignature, verifyGoogleOidcToken } from "./auth.mjs";
import { parseRunnerLabel, vmNameForJob } from "./config.mjs";
import { isTrustedRun } from "./github.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const ACTIVE_VM_STATUSES = new Set(["PROVISIONING", "STAGING", "RUNNING"]);
const COMPLETED_JOB_CHECK_MIN_AGE_MS = 60 * 1000;
const RUN_CACHE_TTL_MS = 30 * 1000;
const RUN_CACHE_MAX_ENTRIES = 128;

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
  const runCache = new Map();

  const getCachedWorkflowRun = async (runId) => {
    const key = String(runId);
    const now = nowImpl();
    const cached = runCache.get(key);
    if (cached && now - cached.fetchedAtMs < RUN_CACHE_TTL_MS) {
      return cached.promise;
    }
    if (runCache.size >= RUN_CACHE_MAX_ENTRIES) {
      runCache.clear();
    }
    const promise = github.getWorkflowRun(runId).catch((error) => {
      runCache.delete(key);
      throw error;
    });
    runCache.set(key, { fetchedAtMs: now, promise });
    return promise;
  };

  const cleanupJitRunner = async (runnerId, context) => {
    if (!runnerId) return;
    try {
      await github.deleteRunner(runnerId);
    } catch (error) {
      log("WARNING", "Failed to clean up unused JIT runner registration", {
        ...context,
        runnerId,
        error: String(error?.message ?? error),
      });
    }
  };

  const provisionJob = async ({
    parsedLabel,
    jobId,
    runOverride = null,
    existingVms = null,
    useRandomSuffix = false,
    operationWaitMs = config.operationWaitMs,
    waitForOperation = true,
    zoneOffset = 0,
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
      // Verify trust before querying job details or GCE instances so untrusted
      // webhooks cannot amplify downstream API calls.
      const run = runOverride ?? (await getCachedWorkflowRun(runId));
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

      if (run.status === "completed") {
        log("INFO", "Skipping job in completed workflow run", {
          runId,
          runAttempt,
          job,
          jobId,
        });
        return { action: "skipped", reason: "not_queued" };
      }

      const [ghJob, vms] = await Promise.all([
        github.getWorkflowJob(jobId),
        existingVms ? Promise.resolve(existingVms) : gce.listRunnerVms(),
      ]);

      if (ghJob?.status !== "queued") {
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

      const maxActiveVms = config.maxActiveVms ?? 8;
      const activeCount = vms.filter((vm) => ACTIVE_VM_STATUSES.has(vm.status)).length;
      if (activeCount >= maxActiveVms) {
        log("WARNING", "Global active VM cap reached; deferring job to reconciler", {
          runId,
          runAttempt,
          job,
          jobId,
          activeCount,
          maxActiveVms,
        });
        return { action: "deferred", reason: "max_active_vms_reached" };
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
        waitForOperation,
        zoneOffset,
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
              await Promise.all([
                gce.deleteVm({ zone: createResult.zone, name: createResult.vmName }),
                cleanupJitRunner(jit.runnerId, { runId, runAttempt, job, jobId }),
              ]);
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

      await cleanupJitRunner(jit.runnerId, { runId, runAttempt, job, jobId });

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
    const startMs = nowImpl();
    const deadlineMs = startMs + (config.reconcileBudgetMs ?? 45_000);
    const staleThresholdMs = config.staleVmMinutes * 60 * 1000;
    const minQueuedAgeMs = (config.minQueuedAgeSeconds ?? 60) * 1000;
    const maxQueuedAgeMs = config.maxQueuedAgeMinutes * 60 * 1000;
    const maxActiveVms = config.maxActiveVms ?? 8;
    const concurrency = Math.max(1, config.reconcileConcurrency ?? 4);

    const vms = await gce.listRunnerVms();
    const reaped = [];
    const remainingVms = [];

    // Reap terminated, stale, and completed-job VMs in parallel.
    await Promise.all(
      vms.map(async (vm) => {
        const createdAtMs = parseTimestampMs(vm.creationTimestamp);
        const ageMs = createdAtMs > 0 ? Math.max(0, startMs - createdAtMs) : 0;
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
      }),
    );

    // Reconcile any trusted queued jobs that lack an active VM using bounded
    // parallelism and non-blocking GCE inserts so reconcile stays under 60s.
    const provisioned = [];
    const skipped = [];
    const cancelledRuns = new Set();
    const candidates = [];

    const activeRuns = await github.listActiveRuns(config.workflowPath);
    for (const run of activeRuns) {
      if (nowImpl() >= deadlineMs) break;
      const trust = isTrustedRun(run, {
        repository: config.repository,
        workflowPath: config.workflowPath,
      });
      if (!trust.trusted) continue;

      const jobs = await github.listAttemptJobs(run.id, run.run_attempt ?? 1);
      for (const ghJob of jobs) {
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
        const queuedAgeMs = queuedAtMs > 0 ? Math.max(0, startMs - queuedAtMs) : 0;
        if (queuedAtMs > 0 && queuedAgeMs < minQueuedAgeMs) {
          skipped.push({ jobId: ghJob.id, job: parsedLabel.job, reason: "too_young" });
          continue;
        }
        if (queuedAtMs > 0 && queuedAgeMs > maxQueuedAgeMs) {
          skipped.push({ jobId: ghJob.id, job: parsedLabel.job, reason: "queued_too_long" });
          if (!cancelledRuns.has(run.id) && github.cancelWorkflowRun) {
            cancelledRuns.add(run.id);
            try {
              const cancelResult = await github.cancelWorkflowRun(run.id);
              log("ERROR", "Queued job exceeded max age; attempted run cancellation", {
                runId: String(run.id),
                jobId: ghJob.id,
                job: parsedLabel.job,
                cancelled: cancelResult?.cancelled ?? false,
                reason: cancelResult?.reason ?? "",
              });
            } catch (error) {
              log("ERROR", "Failed to cancel expired queued run", {
                runId: String(run.id),
                jobId: ghJob.id,
                error: String(error?.message ?? error),
              });
            }
          }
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
        candidates.push({ run, ghJob, parsedLabel });
      }
    }

    let quotaExhausted = false;
    let activeCount = remainingVms.filter((vm) => ACTIVE_VM_STATUSES.has(vm.status)).length;
    const baseZoneOffset = Math.floor(startMs / 60_000);

    for (let index = 0; index < candidates.length; index += concurrency) {
      if (quotaExhausted || nowImpl() >= deadlineMs) break;
      const slots = Math.max(0, maxActiveVms - activeCount);
      if (slots === 0) {
        for (const item of candidates.slice(index)) {
          skipped.push({
            jobId: item.ghJob.id,
            job: item.parsedLabel.job,
            reason: "max_active_vms_reached",
          });
        }
        break;
      }
      const batch = candidates.slice(index, index + Math.min(concurrency, slots));
      const results = await Promise.all(
        batch.map((item, batchIdx) =>
          provisionJob({
            parsedLabel: item.parsedLabel,
            jobId: item.ghJob.id,
            runOverride: item.run,
            existingVms: remainingVms,
            useRandomSuffix: true,
            operationWaitMs: Math.max(1000, deadlineMs - nowImpl()),
            waitForOperation: false,
            zoneOffset: baseZoneOffset + index + batchIdx,
          }).then((result) => ({ item, result })),
        ),
      );
      for (const { item, result } of results) {
        if (result.action === "provisioned") {
          activeCount += 1;
          provisioned.push({
            jobId: item.ghJob.id,
            job: item.parsedLabel.job,
            vmName: result.vmName,
            zone: result.zone,
          });
          remainingVms.push({
            name: result.vmName,
            zone: result.zone,
            status: "PROVISIONING",
            labels: {
              "ci-runner": "true",
              "gh-run-id": item.parsedLabel.runId,
              "gh-run-attempt": item.parsedLabel.runAttempt,
              "gh-job": item.parsedLabel.job,
              "gh-job-id": String(item.ghJob.id),
            },
          });
        } else {
          skipped.push({
            jobId: item.ghJob.id,
            job: item.parsedLabel.job,
            reason: result.reason,
          });
          if (result.reason === "quota_exhausted" || result.reason === "max_active_vms_reached") {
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
        // Never derive expected audience from untrusted request headers.
        const auth = await verifyGoogleOidcToken({
          authHeader: req.headers.authorization,
          expectedEmail: config.reaperServiceAccount,
          expectedAudience: config.reaperAudience,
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
