import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { openai } from "@usine/core/agent/provider";
import { Effect, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { checkedPreflight, harnessModels, loginUnavailable, type ProbeTarget } from "../runtime.ts";
import { type ChildHost, isRemoteHost } from "../../child-host/child-host.ts";
import { probeBinary } from "../../preflight/command.ts";
import { WorkingDirectory } from "../../runtime.ts";
import { CodexAppServer, type CodexClient, codexConfigArgs } from "./app-server.ts";
import { initializeCodex, verifyCodexAccount } from "./account.ts";
import { codex } from "./descriptor.ts";
import { codexModelNames, listCodexModels } from "./model.ts";

/**
 * The accepted Codex CLI versions: the installed release, then the release that recorded the Codex
 * replay fixtures.
 */
export const supportedCodexVersions = codex.worker.versions;

/** Returns the error for `codex --version` output that names no supported Codex CLI version. */
export const unsupportedCodexVersion = (version: string): Option.Option<HarnessUnavailableError> =>
  supportedCodexVersions.some((supported) => version === `codex-cli ${supported}`)
    ? Option.none()
    : Option.some(
        HarnessUnavailableError.make({
          harness: Harness.make("codex"),
          capability: "version",
          message: `The worker has ${/^codex-cli [0-9]+\.[0-9]+\.[0-9]+$/u.test(version) ? version : "an unrecognized Codex version"}. Install a supported Codex CLI version: ${supportedCodexVersions.join(", ")}.`,
        }),
      );

/** Returns a scoped connection to the worker's app server, initialized for requests. */
const openServer = Effect.fn("CodexRuntime.openPreflightServer")(function* (
  target: ProbeTarget,
  host: ChildHost,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker });
  const server = yield* CodexAppServer;
  const client: CodexClient = {
    cwd: WorkingDirectory.make(homedir()),
    sessionId: Option.none(),
    environment: target.environment,
    host,
  };
  const connection = yield* server.open(client);
  yield* initializeCodex(connection);
  return { client, connection };
});

const check = Effect.fn("CodexRuntime.check")(function* (brain: BrainSpec, target: ProbeTarget) {
  yield* Effect.annotateCurrentSpan({
    harness: brain.harness,
    model: brain.model,
    worker: target.worker,
  });
  const probe = (command: string, args: ReadonlyArray<string>) =>
    probeBinary(codex, target, command, args);
  if (isRemoteHost(target.host)) yield* probe("node", ["--version"]);
  const version = yield* probe("codex", [...codexConfigArgs, "--version"]);
  const unsupported = unsupportedCodexVersion(version);
  if (Option.isSome(unsupported)) return yield* unsupported.value;
  if (target.credential !== "host-login") {
    yield* Effect.logInfo("Harness uses an external credential; skipped the host login check", {
      harness: brain.harness,
      credential: target.credential,
      worker: target.worker,
    });
    return;
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { connection } = yield* openServer(target, target.host);
      yield* verifyCodexAccount(connection, brain.model);
    }),
  ).pipe(
    Effect.catchTag("PoolUnavailableError", (error) => loginUnavailable(brain, error.message)),
  );
});

/** Lists the models of the app server's catalog, as a launch reads them. */
const readModels = Effect.fn("CodexRuntime.readModels")(function* (
  brain: BrainSpec,
  target: ProbeTarget,
  host: ChildHost,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker, credential: target.credential });
  const { client, connection } = yield* openServer(target, host);
  const models = yield* listCodexModels(connection, client);
  return harnessModels(brain, openai, codexModelNames(models));
}, Effect.scoped);

/** Captures the process and account services used by Codex preflight. */
export const codexPreflight = Effect.gen(function* () {
  const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | CodexAppServer>();
  return checkedPreflight(
    (brain, target) =>
      check(brain, target).pipe(Effect.as(Option.none()), Effect.provideContext(context)),
    Option.some((brain, target, host) =>
      readModels(brain, target, host).pipe(Effect.provideContext(context)),
    ),
  );
});
