// The worker thread of registry.mjs: serves the registry documents that it receives, by name, and the
// tarballs that it receives later.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { parentPort, workerData } from "node:worker_threads";

const TARBALLS = "/-/tarballs/";
const tarballs = [];

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://127.0.0.1");
  if (pathname.startsWith(TARBALLS)) {
    const tarball = tarballs[Number.parseInt(pathname.slice(TARBALLS.length), 10)];
    response.writeHead(tarball === undefined ? 404 : 200);
    response.end(tarball === undefined ? "" : readFileSync(tarball));
    return;
  }
  const name = decodeURIComponent(pathname.slice(1));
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

parentPort.on("message", ({ tarball, manifest }) => {
  const { name, version, dist } = manifest;
  const document = workerData.get(name) ?? { name, versions: {} };
  const url = `http://127.0.0.1:${server.address().port}${TARBALLS}${tarballs.push(tarball) - 1}.tgz`;
  workerData.set(name, {
    ...document,
    "dist-tags": { latest: version },
    versions: { ...document.versions, [version]: { ...manifest, dist: { ...dist, tarball: url } } },
  });
});

server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
