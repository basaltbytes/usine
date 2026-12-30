// The worker thread of registry.mjs: serves the registry documents that it receives, by name.
import { createServer } from "node:http";
import { parentPort, workerData } from "node:worker_threads";

const server = createServer((request, response) => {
  const name = decodeURIComponent(request.url.slice(1));
  const document = workerData.get(name);
  response.writeHead(document === undefined ? 404 : 200, {
    "content-type": "application/json",
    // The next registry can get the same port with other versions.
    "cache-control": "no-store",
  });
  // npm prints `error`.
  response.end(
    JSON.stringify(
      document ?? { error: `pnpm-lock.yaml resolves no ${name} for the packages to install` },
    ),
  );
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
