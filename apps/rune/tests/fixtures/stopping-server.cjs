// A server that counts its stop requests in `signals`: each `SIGTERM`, and each line `stop` when it
// takes them from its input. Files in the instance folder say how it behaves:
// - `handover`: a number is how many milliseconds it hands over before it exits. With `ignore`
//   nothing ends it, with `deaf` it reads no input, and with anything else only the second request
//   ends it.
// - `startup` keeps it from being ready: `recovers` after its version answers, `busy` while it
//   takes the request for its version and doesn't answer, and `migrates` before that.
// - `short-steps` is how many of its runs finish a short step. Another run never does. Without the
//   file, it doesn't tell what a restart does to its runs.
// - `no-token` keeps it from writing the admin token.
const fs = require("node:fs");
const http = require("node:http");
const read = (name) => (fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "");
fs.mkdirSync(".usine", { recursive: true });
if (!fs.existsSync("no-token")) fs.writeFileSync(".usine/admin-token", "mock-admin-token");
fs.writeFileSync(".usine/instance.json", "{}");
let signals = 0;
const stop = () => {
  signals += 1;
  fs.writeFileSync(".usine/instance.json", JSON.stringify({ stoppingSince: "now" }));
  fs.writeFileSync("signals", String(signals));
  const handover = read("handover");
  if (handover === "ignore") return;
  if (signals === 2) process.exit(0);
  if (!Number.isNaN(Number(handover))) setTimeout(() => process.exit(0), Number(handover));
};
process.on("SIGTERM", stop);
if (process.env.USINE_STOP_REQUESTS === "stdin" && read("handover") !== "deaf")
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line) => line === "stop" && stop());
const versions = {
  release: "0.14.0",
  api: "0.14.0",
  major: null,
  revision: null,
  minimumClientRevision: null,
};
const upgrade = () => {
  const attempts = Array.from({ length: Number(read("short-steps")) }, (_, index) => ({
    run: `run-${index}`,
    effect: "waits",
    reason: "It stores its results.",
  }));
  attempts.push({ run: "run-agent", effect: "resumes", reason: "Its agent runs." });
  const release = { running: "0.14.0", channel: "latest", mode: "off", supported: false };
  return { ...release, phase: "idle", attempts };
};
http
  .createServer((req, res) => {
    const startup = read("startup");
    if (startup === "busy" && req.url === "/api/version") return;
    const body = {
      "/api/ready": { ok: true },
      "/api/version": "0.14.0",
      "/api/versions": versions,
      "/api/upgrade": fs.existsSync("short-steps") ? upgrade() : undefined,
    }[req.url];
    const starts = startup === "migrates" || (startup !== "" && req.url === "/api/ready");
    res.writeHead(starts ? 503 : body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  })
  .listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1");
