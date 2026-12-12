import { once } from "node:events";
import { availableParallelism } from "node:os";
import { isMainThread, Worker } from "node:worker_threads";

if (!isMainThread) {
  // Keep the worker busy until the parent terminates it.
  for (;;) Math.random();
}

export const repeat = async (idle, loaded, run) => {
  const workers = [];
  try {
    for (let number = 1; number <= idle + loaded; number++) {
      if (number === idle + 1) {
        for (let i = 0; i < availableParallelism(); i++)
          workers.push(new Worker(new URL(import.meta.url)));
        await Promise.all(workers.map((worker) => once(worker, "online")));
      }
      console.log(`Run ${number} of ${idle + loaded} (${number <= idle ? "idle" : "under load"})`);
      run(number);
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
