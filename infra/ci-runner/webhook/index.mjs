// Cloud Run HTTP server entrypoint for ephemeral CI runner provisioning.
import { createServer } from "node:http";
import { loadConfig } from "./config.mjs";
import { createGceClient } from "./gce.mjs";
import { createGitHubClient } from "./github.mjs";
import { createJsonLogger, createRequestHandler } from "./handler.mjs";

const log = createJsonLogger();
const config = loadConfig(process.env);

const github = createGitHubClient({
  token: config.githubToken,
  repository: config.repository,
});

const gce = createGceClient({
  project: config.gcpProject,
  region: config.gcpRegion,
  zones: config.gcpZones,
  network: config.gcpNetwork,
  subnet: config.gcpSubnet,
  runnerImage: config.gcpRunnerImage,
  maxRunDurationSeconds: config.maxRunDurationSeconds,
  log,
});

const handler = createRequestHandler({ config, github, gce, log });
const server = createServer(handler);

server.listen(config.port, () => {
  log("INFO", "CI runner webhook server listening", {
    port: config.port,
    repository: config.repository,
    region: config.gcpRegion,
    zones: config.gcpZones,
  });
});

const shutdown = (signal) => {
  log("INFO", "Shutting down CI runner webhook server", { signal });
  server.close(() => {
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
