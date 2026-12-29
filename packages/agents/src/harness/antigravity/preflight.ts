import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { google } from "@usine/core/agent/provider";
import { MessageSizeMib } from "@usine/core/worker";
import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { type ChildHost, isRemoteHost } from "../../child-host/child-host.ts";
import { probeBinary } from "../../preflight/command.ts";
import { WorkingDirectory } from "../../runtime.ts";
import { checkedPreflight, harnessModels, loginUnavailable, type ProbeTarget } from "../runtime.ts";
import { meetsMinimum, releaseOf } from "../version.ts";
import { AcpInitializeResult, AcpSessionResult, decodeResponse } from "./codec.ts";
import {
  AntigravityAcpServer,
  type AntigravityClient,
  AntigravityRequestRefused,
} from "./connection.ts";
import { ANTIGRAVITY_CLI_VERSION, antigravity } from "./descriptor.ts";
import { antigravityModelNames } from "./model.ts";

/** Returns the error for `agy --version` output older than the required Antigravity CLI release. */
export const unsupportedAntigravityVersion = (
  version: string,
): Option.Option<HarnessUnavailableError> => {
  if (meetsMinimum(version, ANTIGRAVITY_CLI_VERSION)) return Option.none();
  const parsed = releaseOf(version);
  return Option.some(
    HarnessUnavailableError.make({
      harness: Harness.make("antigravity"),
      capability: "version",
      message: `The worker has ${Option.isSome(parsed) ? `agy ${parsed.value}` : "an unrecognized Antigravity CLI version"}. Install Antigravity CLI ${ANTIGRAVITY_CLI_VERSION} or later.`,
    }),
  );
};

const PREFLIGHT_FRAME = MessageSizeMib.make(4);

/** Opens a scoped ACP session on `host` and drains notifications in the background. */
const openPreflightSession = Effect.fn("AntigravityRuntime.openPreflightSession")(function* (
  target: ProbeTarget,
  { host, serverText }: Required<Pick<AntigravityClient, "host" | "serverText">>,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker });
  const server = yield* AntigravityAcpServer;
  const localHome = target.environment.HOME;
  const cwd = WorkingDirectory.make(
    isRemoteHost(host) ? "/" : localHome !== undefined && localHome !== "" ? localHome : "/",
  );
  const client: AntigravityClient = {
    cwd,
    sessionId: Option.none(),
    environment: target.environment,
    host,
    protocolFrameMib: PREFLIGHT_FRAME,
    serverText,
  };
  const connection = yield* server.open(client);
  yield* connection.notifications.pipe(
    Stream.runDrain,
    Effect.tapError(({ _tag, operation }) =>
      Effect.logInfo("Preflight Antigravity ACP notifications ended with an error", {
        harness: antigravity.id,
        worker: target.worker,
        errorTag: _tag,
        operation,
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const initRaw = yield* connection.request("launch", "initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  yield* decodeResponse(AcpInitializeResult, "launch", client, "initialize response", initRaw);
  const sessionRaw = yield* connection.request("launch", "session/new", {
    cwd,
    mcpServers: [],
  });
  const session = yield* decodeResponse(
    AcpSessionResult,
    "launch",
    client,
    "session/new response",
    sessionRaw,
  );
  yield* connection.request("launch", "session/close", { sessionId: session.sessionId }).pipe(
    Effect.tapError(({ _tag, operation }) =>
      Effect.logDebug("Ignoring error closing preflight Antigravity session", {
        worker: target.worker,
        errorTag: _tag,
        operation,
      }),
    ),
    Effect.ignore,
  );
  return session;
});

const isRefused = Schema.is(AntigravityRequestRefused);

const check = Effect.fn("AntigravityRuntime.check")(function* (
  brain: BrainSpec,
  target: ProbeTarget,
) {
  yield* Effect.annotateCurrentSpan({
    harness: brain.harness,
    model: brain.model,
    worker: target.worker,
  });
  const probe = (command: string, args: ReadonlyArray<string>) =>
    probeBinary(antigravity, target, command, args);
  if (isRemoteHost(target.host)) yield* probe("node", ["--version"]);
  const version = yield* probe("agy", ["--version"]);
  const unsupported = unsupportedAntigravityVersion(version);
  if (Option.isSome(unsupported)) return yield* unsupported.value;
  if (target.credential !== "host-login") {
    yield* Effect.logInfo("Harness uses an external credential; skipped the host login check", {
      harness: brain.harness,
      credential: target.credential,
      worker: target.worker,
    });
    return Option.none();
  }
  const session = yield* Effect.scoped(
    openPreflightSession(target, { host: target.host, serverText: "report" }),
  ).pipe(
    Effect.catchIf(
      ({ cause }) => isRefused(cause) && cause.reason === "authentication",
      () =>
        loginUnavailable(
          brain,
          "Antigravity is not signed in on this worker. Run `agy login --no-browser` or configure GEMINI_API_KEY.",
        ),
    ),
  );
  return Option.some(harnessModels(brain, google, antigravityModelNames(session)));
});

const readModels = Effect.fn("AntigravityRuntime.readModels")(
  function* (brain: BrainSpec, target: ProbeTarget, host: ChildHost) {
    yield* Effect.annotateCurrentSpan({ worker: target.worker, credential: target.credential });
    const session = yield* openPreflightSession(target, { host, serverText: "withhold" });
    return harnessModels(brain, google, antigravityModelNames(session));
  },
  (effect, brain) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchIf(
        ({ cause }) => isRefused(cause) && cause.reason === "authentication",
        () =>
          loginUnavailable(
            brain,
            "Google refused the credential that Antigravity uses on the worker. Check GEMINI_API_KEY or sign in again with `agy login --no-browser`.",
          ),
      ),
    ),
);

/** Captures the process and ACP server services used by Antigravity preflight. */
export const antigravityPreflight = Effect.gen(function* () {
  const context = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | AntigravityAcpServer
  >();
  return checkedPreflight(
    (brain, target) => check(brain, target).pipe(Effect.provideContext(context)),
    Option.some((brain, target, host) =>
      readModels(brain, target, host).pipe(Effect.provideContext(context)),
    ),
  );
});
