// Tests replace only Linux process identity; process execution and journals remain real.
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics processEnv:off
import { spawnSync } from "node:child_process";
import { signal } from "../../src/child-host/worker/files.ts";
import { run as runOwner } from "../../src/child-host/worker/owner.ts";

import type { WorkerSources } from "../../src/child-host/worker/program.ts";

export const run = (sources: WorkerSources) =>
  runOwner(sources, (pid) => {
    const role = pid === process.pid ? "owner" : "lifeline";
    if (process.argv[1] === "supervise" && process.env.WORKER_TEST_MISSING_IDENTITY === role)
      return null;
    // The test runner reaps its own child, so each stop poll can skip spawning ps to detect zombies.
    if (process.env.WORKER_TEST_CHILD_PID === String(pid))
      return signal(pid, 0) ? `test-boot:${pid}` : null;
    const status = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
    if (status.error !== undefined) throw status.error;
    if (status.status !== 0 || status.stdout.trim().startsWith("Z")) return null;
    return `test-boot:${pid}`;
  });
