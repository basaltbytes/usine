import type { StepOutputStore } from "@usine/engine/step-outputs";
import type { RunDatabase, TranscriptCodec } from "@usine/engine/database";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import type { UsineConfig } from "@usine/config/factory";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { GitHubCredentials } from "@usine/github/github-app";
import { Effect, Layer, Option } from "effect";
import { cloudflareWorkersOf, layer as cloudflareLayer } from "./cloudflare.ts";
import { layer as localLayer } from "./local.ts";
import { UnsupportedWorkerError } from "./scheduler/scheduler.ts";
import { layer as sshLayer, sshWorkerRecordsDirectory, sshWorkersOf } from "./ssh.ts";

/**
 * Returns the label of the instance that owns SSH containers and Cloudflare sandboxes: the GitHub
 * App, the instance's identity (ADR 0011). The server refuses these Workers without the App's
 * credentials, so their absence here is a defect.
 */
const appInstance = Effect.gen(function* () {
  const credentials = yield* Effect.serviceOption(GitHubCredentials);
  if (Option.isNone(credentials))
    return yield* Effect.die(
      "SSH and Cloudflare Workers need the GitHub App's credentials, which are absent",
    );
  return `github-app-${String(credentials.value.appId)}`;
});

/**
 * Provides the engine for the Workers in `config`: the SSH executor if every Worker is `ssh`, the
 * Cloudflare executor if every Worker is `cloudflare`, otherwise the local one. Fails at startup
 * with `UnsupportedWorkerError` naming the first `exe.dev` Worker, which no executor runs, and
 * otherwise the first Worker whose kind differs from the selected executor's. The SSH and
 * Cloudflare executors read `GitHubCredentials` from the context. The SSH executor labels its
 * Attempt containers with `instanceId`, so that instances that share the GitHub App and a machine
 * keep each other's.
 */
export const workerEngineLayer = (
  instanceDirectory: InstanceDirectory,
  instanceId: InstanceId,
  config: UsineConfig,
  brains: ReadonlyArray<BrainSpec>,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec,
    EnginePersistenceError
  > = localSqliteLayer(instanceDirectory),
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const workers = config.workers.map(({ name }) => name).join(",");
      const exeDev = config.workers.find(({ kind }) => kind === "exe.dev");
      if (exeDev !== undefined) {
        yield* Effect.logError("Refused an exe.dev Worker, which no executor runs", {
          worker: exeDev.name,
          workers,
        });
        return yield* UnsupportedWorkerError.make({ worker: exeDev.name, kind: exeDev.kind });
      }
      const ssh = sshWorkersOf(config);
      if (ssh.length === config.workers.length) {
        const instance = yield* appInstance;
        yield* Effect.logInfo("Running Attempts on SSH Workers", {
          workers,
          instance,
          instanceId,
          behindGateway: ssh
            .filter(({ gateway }) => Option.isSome(gateway))
            .map(({ name }) => name)
            .join(","),
          provisioned: ssh
            .filter(({ provisioner }) => Option.isSome(provisioner))
            .map(({ name }) => name)
            .join(","),
        });
        return sshLayer(
          instanceDirectory,
          config,
          brains,
          {
            workers: [],
            instance,
            instanceId,
            knownHostsDirectory: `${instanceDirectory}/.usine/known-hosts`,
            workerRecordsDirectory: sshWorkerRecordsDirectory(instanceDirectory),
          },
          database,
        );
      }
      if (cloudflareWorkersOf(config).length === config.workers.length) {
        const instance = yield* appInstance;
        yield* Effect.logInfo("Running Attempts in Cloudflare sandboxes", {
          workers,
          instance,
          workerUrls: cloudflareWorkersOf(config)
            .map(({ workerUrl }) => workerUrl.origin)
            .join(","),
        });
        return cloudflareLayer(
          instanceDirectory,
          config,
          brains,
          { workers: [], instance },
          database,
        );
      }
      yield* Effect.logInfo("Running Attempts with the local executor", { workers });
      return localLayer(instanceDirectory, config, brains, {}, database);
    }),
  );
