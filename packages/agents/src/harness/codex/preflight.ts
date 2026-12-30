import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { openai } from "@usine/core/agent/provider";
import { MessageSizeMib } from "@usine/core/worker";
import { Effect, Option, Order, Schema, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { checkedPreflight, harnessModels, loginUnavailable, type ProbeTarget } from "../runtime.ts";
import { type ChildHost, isRemoteHost } from "../../child-host/child-host.ts";
import { probeBinary } from "../../preflight/command.ts";
import { WorkingDirectory } from "../../runtime.ts";
import { CodexAppServer, codexConfigArgs } from "./app-server.ts";
import { type CodexClient, CodexRequestRefused } from "./connection.ts";
import { initializeCodex, verifyCodexAccount } from "./account.ts";
import type { Placement } from "../capability.ts";
import {
  exactReleaseOf,
  type Release,
  releaseOf,
  releaseOrder,
  requireMinimumVersion,
} from "../version.ts";
import { CODEX_PROTOCOL } from "../../protocol/codex/version.ts";
import { codex } from "./descriptor.ts";
import { keychainSignIn } from "./home.ts";
import { codexModelNames, listCodexModels } from "./model.ts";

/**
 * The Codex CLI versions accepted in an image that usine builds: the installed release, then the
 * release that recorded the Codex replay fixtures.
 */
export const supportedCodexVersions = codex.worker.versions;

/**
 * Returns the error for `codex --version` output in an image that usine builds, if it names no
 * supported Codex CLI version.
 */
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

/**
 * Returns whether usine installed the CLI that runs at `placement`: in the attempt image, or in the
 * image of a Cloudflare sandbox. Everywhere else, the user installs and updates it.
 */
const runsInImage = (placement: Placement): boolean =>
  placement === "container" || placement === "sandbox";

/**
 * Returns the release on the `codex-cli` line of `codex --version` output, or `None` unless exactly
 * one line has `codex-cli` as its first word, with only a release after it. A wrapper around the CLI
 * can print its own lines, such as `codex-cli-wrapper: using /usr/bin/codex`.
 */
const codexRelease = (output: string): Option.Option<Release> => {
  const lines = output
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(([name]) => name === "codex-cli");
  return lines.length === 1 ? exactReleaseOf((lines[0] ?? []).slice(1).join(" ")) : Option.none();
};

const decoderRelease = releaseOf(CODEX_PROTOCOL.version);

/** Checks the `codex --version` output `version` against the releases that `target` can run. */
const checkVersion = Effect.fn("CodexRuntime.checkVersion")(function* (
  target: ProbeTarget,
  version: string,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker, placement: target.placement });
  if (runsInImage(target.placement)) {
    const unsupported = unsupportedCodexVersion(version);
    if (Option.isSome(unsupported)) return yield* unsupported.value;
    return;
  }
  const installed = codexRelease(version);
  yield* requireMinimumVersion(codex, target, installed);
  const newer = Option.filter(installed, (release) =>
    Option.exists(decoderRelease, (decoders) =>
      Order.isGreaterThan(releaseOrder)(release, decoders),
    ),
  );
  if (Option.isSome(newer))
    yield* Effect.logInfo("The installed Codex CLI is newer than the release of usine's decoders", {
      harness: codex.id,
      worker: target.worker,
      placement: target.placement,
      version: newer.value.text,
      decoders: CODEX_PROTOCOL.version,
    });
});

/** The longest line that the app server can send to a preflight, which holds it in memory. */
const PREFLIGHT_FRAME = MessageSizeMib.make(4);

/**
 * Returns a scoped connection to the worker's app server, initialized for requests, and discards
 * its notifications.
 */
const openServer = Effect.fn("CodexRuntime.openPreflightServer")(function* (
  target: ProbeTarget,
  { host, serverText }: Required<Pick<CodexClient, "host" | "serverText">>,
) {
  yield* Effect.annotateCurrentSpan({ worker: target.worker });
  const server = yield* CodexAppServer;
  const client: CodexClient = {
    cwd: WorkingDirectory.make(homedir()),
    sessionId: Option.none(),
    environment: target.environment,
    host,
    confined: target.placement === "computer",
    protocolFrameMib: PREFLIGHT_FRAME,
    serverText,
  };
  const connection = yield* server.open(client);
  // A failed connection also fails the request that waits on it, which reports the error. The log
  // leaves out the message, which can have text from the app server.
  yield* connection.notifications.pipe(
    Stream.runDrain,
    Effect.tapError(({ _tag, operation }) =>
      Effect.logInfo("The notifications of a preflight's Codex app-server ended with an error", {
        harness: codex.id,
        worker: target.worker,
        errorTag: _tag,
        operation,
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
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
  yield* checkVersion(target, version);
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
      const { connection } = yield* openServer(target, {
        host: target.host,
        serverText: "report",
      });
      yield* verifyCodexAccount(connection, brain.model);
    }),
  ).pipe(
    Effect.catchTag("PoolUnavailableError", (error) =>
      target.placement === "computer"
        ? Effect.flatMap(keychainSignIn(target), (problem) =>
            loginUnavailable(
              brain,
              Option.getOrElse(
                problem,
                () => "Codex isn't signed in on this computer. Run codex login there.",
              ),
            ),
          )
        : loginUnavailable(brain, error.message),
    ),
  );
});

const isRefused = Schema.is(CodexRequestRefused);

/**
 * Lists the models of the app server's catalog, as a launch reads them. Fails with
 * `HarnessUnavailableError` if the credential of `host` was refused.
 */
const readModels = Effect.fn("CodexRuntime.readModels")(
  function* (brain: BrainSpec, target: ProbeTarget, host: ChildHost) {
    yield* Effect.annotateCurrentSpan({ worker: target.worker, credential: target.credential });
    const { client, connection } = yield* openServer(target, { host, serverText: "withhold" });
    const models = yield* listCodexModels(connection, client);
    return harnessModels(brain, openai, codexModelNames(models));
  },
  (effect, brain) =>
    effect.pipe(
      Effect.scoped,
      Effect.catchIf(
        ({ cause }) => isRefused(cause) && cause.reason === "authentication",
        () =>
          loginUnavailable(
            brain,
            "OpenAI refused the credential that Codex uses on the worker. Check the API key, or connect ChatGPT again.",
          ),
      ),
    ),
);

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
