import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { google } from "@usine/core/agent/provider";
import { MessageSizeMib } from "@usine/core/worker";
import { Effect, Option, Schema, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { type ChildHost, isRemoteHost } from "../../child-host/child-host.ts";
import { probeBinary, probeFailed, probeOutput } from "../../preflight/command.ts";
import { HostLoginLock, WorkingDirectory } from "../../runtime.ts";
import type { Placement } from "../capability.ts";
import { checkedPreflight, harnessModels, loginUnavailable, ProbeTarget } from "../runtime.ts";
import { meetsMinimum, releaseOf } from "../version.ts";
import { withAntigravityHostLogin } from "./acp-server.ts";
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
  const parsed = releaseOf(version);
  if (meetsMinimum(parsed, releaseOf(ANTIGRAVITY_CLI_VERSION))) return Option.none();
  return Option.some(
    HarnessUnavailableError.make({
      harness: Harness.make("antigravity"),
      capability: "version",
      message: `The worker has ${Option.isSome(parsed) ? `agy ${parsed.value.text}` : "an unrecognized Antigravity CLI version"}. Install Antigravity CLI ${ANTIGRAVITY_CLI_VERSION} or later.`,
    }),
  );
};

const PREFLIGHT_FRAME = MessageSizeMib.make(4);
const AGY_LOGIN_STATUS = ["login", "--status"] as const;

const hostLoginGuidance = (placement: Placement): string =>
  placement === "local" || placement === "orchestrator"
    ? "Antigravity is not signed in on this worker. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser` (or `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login`), or configure GEMINI_API_KEY."
    : "Antigravity is not signed in on this worker. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser` on the worker, or configure GEMINI_API_KEY.";

/** Opens a scoped ACP session on `host` and drains notifications in the background. */
const openPreflightSession = Effect.fn("AntigravityRuntime.openPreflightSession")(function* (
  target: ProbeTarget,
  { host, serverText }: Required<Pick<AntigravityClient, "host" | "serverText">>,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker });
  const server = yield* AntigravityAcpServer;
  const resolved =
    target.credential === "host-login"
      ? withAntigravityHostLogin(host, target.environment)
      : { host, environment: target.environment };
  const localHome = resolved.environment.HOME;
  const cwd = WorkingDirectory.make(
    isRemoteHost(resolved.host)
      ? "/"
      : localHome !== undefined && localHome !== ""
        ? localHome
        : "/",
  );
  const client: AntigravityClient = {
    cwd,
    sessionId: Option.none(),
    environment: resolved.environment,
    host: resolved.host,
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
  if (isRemoteHost(target.host)) yield* probeBinary(antigravity, target, "node", ["--version"]);
  const hostLogin = target.credential === "host-login";
  const agyTarget = hostLogin
    ? ProbeTarget.make({
        ...target,
        ...withAntigravityHostLogin(target.host, target.environment),
      })
    : target;
  const version = yield* probeBinary(antigravity, agyTarget, "agy", ["--version"]);
  const unsupported = unsupportedAntigravityVersion(version);
  if (Option.isSome(unsupported)) return yield* unsupported.value;
  if (!hostLogin) {
    yield* Effect.logInfo("Harness uses an external credential; skipped the host login check", {
      harness: brain.harness,
      credential: target.credential,
      worker: target.worker,
    });
    return;
  }
  const status = yield* probeOutput(
    agyTarget.host,
    agyTarget.environment,
    brain.harness,
    "login",
    "agy",
    AGY_LOGIN_STATUS,
  );
  if (status.exitCode === 0) return;
  const fields = {
    harness: brain.harness,
    worker: target.worker,
    placement: target.placement,
    exitCode: status.exitCode,
  };
  if (status.exitCode === 1) {
    yield* Effect.logWarning("Antigravity host login check reported unauthenticated", fields);
    return yield* loginUnavailable(brain, hostLoginGuidance(target.placement));
  }
  yield* Effect.logWarning("Antigravity host login status command failed", fields);
  return yield* probeFailed(brain.harness, "login", "agy", AGY_LOGIN_STATUS);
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
            "Google refused the credential that Antigravity uses on the worker. Check GEMINI_API_KEY or sign in again with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`.",
          ),
      ),
    ),
);

/** Serializes host-login checks with child startup; lock waits precede the probe deadline. */
export const antigravityPreflight = Effect.gen(function* () {
  const context = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | AntigravityAcpServer
  >();
  const logins = yield* HostLoginLock;
  const preflight = checkedPreflight(
    (brain, target) =>
      check(brain, target).pipe(Effect.as(Option.none()), Effect.provideContext(context)),
    Option.some((brain, target, host) =>
      readModels(brain, target, host).pipe(Effect.provideContext(context)),
    ),
  );
  return Effect.fn("AntigravityRuntime.preflight")(function* (
    brain: BrainSpec,
    target: ProbeTarget,
  ) {
    yield* Effect.annotateCurrentSpan({
      harness: brain.harness,
      model: brain.model,
      worker: target.worker,
    });
    if (target.credential !== "host-login") return yield* preflight(brain, target);
    const fields = {
      harness: brain.harness,
      worker: target.worker,
      ...Option.match(target.machine, { onNone: () => ({}), onSome: (machine) => ({ machine }) }),
    };
    yield* Effect.logInfo("Waiting for the host login lock to check the Antigravity login", fields);
    return yield* Effect.logInfo(
      "Acquired the host login lock; checking the Antigravity login",
      fields,
    ).pipe(
      Effect.andThen(preflight(brain, target)),
      logins.withLock(brain.harness, target.worker, target.machine),
    );
  });
});
