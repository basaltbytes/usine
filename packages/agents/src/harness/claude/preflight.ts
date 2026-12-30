import { BrainSpec } from "@usine/core/agent/brain";
import { anthropic } from "@usine/core/agent/provider";
import { Effect, Option, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { checkedPreflight, harnessModels, loginUnavailable, type ProbeTarget } from "../runtime.ts";
import { type ChildHost, isRemoteHost } from "../../child-host/child-host.ts";
import { probeBinary, probeFailed, probeOutput } from "../../preflight/command.ts";
import { MAX_PROTOCOL_LINE_BYTES } from "../../child-host/lines.ts";
import { sdkProcessSpawner } from "../../child-host/sdk.ts";
import { HostLoginLock, SessionOperationError } from "../../runtime.ts";
import type { Placement } from "../capability.ts";
import { releaseOf, requireMinimumVersion } from "../version.ts";
import { claude } from "./descriptor.ts";
import { claudeModelNames } from "./model.ts";
import { processEnvironment } from "./options.ts";
import { AsyncInput, ClaudeSdk } from "./sdk.ts";

const ClaudeAuthentication = Schema.Struct({
  loggedIn: Schema.Boolean,
  authMethod: Schema.String,
  apiProvider: Schema.String,
  subscriptionType: Schema.String.pipe(Schema.NullishOr, Schema.optionalKey),
});
export const decodeClaudeAuthentication = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClaudeAuthentication),
);
/** The part of the SDK's model list that a preflight reads. The SDK doesn't check Claude Code's answer. */
const decodeModelNames = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({ value: Schema.String, resolvedModel: Schema.optionalKey(Schema.String) }),
  ),
);
const CLAUDE_AUTH_STATUS = ["auth", "status", "--json"];

/**
 * The arguments that read the login that a session at `placement` uses. On a member's computer a
 * session loads no settings file, so an API key in one isn't its login.
 */
export const authStatus = (placement: Placement) =>
  placement === "computer" ? ["--setting-sources=", ...CLAUDE_AUTH_STATUS] : CLAUDE_AUTH_STATUS;

const check = Effect.fn("ClaudeRuntime.check")(function* (brain: BrainSpec, target: ProbeTarget) {
  const { host, environment } = target;
  yield* Effect.annotateCurrentSpan({
    harness: brain.harness,
    model: brain.model,
    worker: target.worker,
  });
  if (isRemoteHost(host)) yield* probeBinary(claude, target, "node", ["--version"]);
  const version = yield* probeBinary(claude, target, "claude", ["--version"]);
  if (target.placement === "computer")
    yield* requireMinimumVersion(claude, target, releaseOf(version));
  if (target.credential !== "host-login") {
    yield* Effect.logInfo("Harness uses an external credential; skipped the host login check", {
      harness: brain.harness,
      credential: target.credential,
      worker: target.worker,
    });
    return;
  }
  const status = yield* probeOutput(
    host,
    environment,
    brain.harness,
    "login",
    "claude",
    authStatus(target.placement),
  );
  // Claude prints the same status and exits 1 when not logged in.
  const auth =
    status.exitCode === 0 || status.exitCode === 1
      ? decodeClaudeAuthentication(status.stdout)
      : Option.none();
  if (Option.isNone(auth))
    return yield* status.exitCode === 0
      ? loginUnavailable(brain, "Claude returned an unrecognized login status")
      : probeFailed(brain.harness, "login", "claude", CLAUDE_AUTH_STATUS);
  const { loggedIn, authMethod, apiProvider } = auth.value;
  if (
    status.exitCode !== 0 ||
    !loggedIn ||
    !["claude.ai", "oauth_token", "api_key"].includes(authMethod) ||
    apiProvider !== "firstParty"
  )
    return yield* loginUnavailable(
      brain,
      `Claude Code needs a subscription login or API key. Run claude auth login on ${target.placement === "computer" ? "this computer" : "the worker"}.`,
    );
});

/** Returns `error` without its cause, which has Claude Code's stderr. */
const withoutCause = ({ operation, sessionId, message }: SessionOperationError) =>
  SessionOperationError.make({ operation, sessionId, message, cause: undefined });

/**
 * Lists the models that Claude Code offers on the worker, as a launch reads them. Starts Claude
 * Code in `/` without a prompt, tools, MCP servers, or hooks, so the read sends no model request.
 * Fails if Claude Code prints more than `MAX_PROTOCOL_LINE_BYTES`, far above its answer, or if its
 * answer isn't a model list.
 */
const readModels = Effect.fn("ClaudeRuntime.readModels")(
  function* (brain: BrainSpec, target: ProbeTarget, host: ChildHost) {
    yield* Effect.annotateCurrentSpan({ worker: target.worker, credential: target.credential });
    const sdk = yield* ClaudeSdk;
    const owner = yield* sdkProcessSpawner(
      { host, cwd: "/", sessionId: Option.none(), environment: target.environment },
      { maxOutputBytes: MAX_PROTOCOL_LINE_BYTES },
    );
    const input = new AsyncInput();
    const query = yield* Effect.acquireRelease(
      Effect.sync(() =>
        sdk.open(
          input,
          {
            cwd: "/",
            env: processEnvironment(target.placement, target.environment),
            pathToClaudeCodeExecutable: "claude",
            permissionMode: "dontAsk",
            persistSession: false,
            settings: { disableAllHooks: true },
            settingSources: ["user"],
            // A remote child without a session ID takes no environment, and the SDK adds only names
            // for itself. The credential comes from the host's stdin environment.
            spawnClaudeCodeProcess: (options) =>
              owner.spawn(isRemoteHost(host) ? { ...options, env: {} } : options),
            strictMcpConfig: true,
            tools: [],
          },
          [],
        ),
      ),
      (query) =>
        Effect.sync(() => {
          input.end();
          query.close();
        }),
    );
    const models = yield* Effect.tryPromise({
      try: () => query.supportedModels(),
      catch: (cause) =>
        SessionOperationError.make({
          operation: "launch",
          sessionId: Option.none(),
          message: "Claude model discovery failed",
          cause,
        }),
    }).pipe(Effect.catch((error) => owner.diagnose(error).pipe(Effect.flatMap(Effect.fail))));
    const decoded = decodeModelNames(models);
    if (Option.isNone(decoded))
      return yield* SessionOperationError.make({
        operation: "launch",
        sessionId: Option.none(),
        message: "Claude returned an invalid model list",
        cause: undefined,
      });
    return harnessModels(brain, anthropic, claudeModelNames(decoded.value));
  },
  Effect.scoped,
  Effect.mapError(withoutCause),
);

/** Serializes host-login checks with child startup; lock waits precede the probe deadline. */
export const claudePreflight = Effect.gen(function* () {
  const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | ClaudeSdk>();
  const logins = yield* HostLoginLock;
  const preflight = checkedPreflight(
    (brain, target) =>
      check(brain, target).pipe(Effect.as(Option.none()), Effect.provideContext(context)),
    Option.some((brain, target, host) =>
      readModels(brain, target, host).pipe(Effect.provideContext(context)),
    ),
  );
  return Effect.fn("ClaudeRuntime.preflight")(function* (brain: BrainSpec, target: ProbeTarget) {
    yield* Effect.annotateCurrentSpan({
      harness: brain.harness,
      model: brain.model,
      worker: target.worker,
    });
    return yield* target.credential === "host-login"
      ? logins.withLock(brain.harness, target.worker, target.machine)(preflight(brain, target))
      : preflight(brain, target);
  });
});
