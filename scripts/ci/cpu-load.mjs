import { once } from "node:events";
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

if (!isMainThread) {
  parentPort.postMessage("ready");
  // Keep the worker busy until the parent terminates it.
  for (;;) Math.random();
}

export const repeat = async (idle, loaded, run, adjust) => {
  const workers = [];
  try {
    for (let number = 1; number <= idle + loaded; number++) {
      if (number === idle + 1) {
        for (let i = 0; i < availableParallelism(); i++)
          workers.push(new Worker(new URL(import.meta.url)));
        await Promise.all(workers.map((worker) => once(worker, "message")));
      }
      const load = workers.length ? `under load, ${workers.length} workers` : "idle";
      console.log(`Run ${number} of ${idle + loaded} (${load})`);
      run(number, workers.length > 0);
      if (adjust) ({ idle, loaded } = adjust(number, idle, loaded));
    }
    return { idle, loaded };
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
