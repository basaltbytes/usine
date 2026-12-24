import { ModelId } from "@usine/core/agent/brain";
import { API_KEY_SIGN_IN, OfferedModel, type SignInLabel } from "@usine/core/computer";
import { Effect, Option, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { AccountResponse } from "../../protocol/codex/codex.ts";
import { WorkingDirectory } from "../../runtime.ts";
import { inspectHarness, planLabel, signedOut } from "../inspect.ts";
import type { ProbeTarget } from "../runtime.ts";
import { initializeCodex } from "./account.ts";
import { CodexAppServer, type CodexClient } from "./app-server.ts";
import { codex } from "./descriptor.ts";
import { listCodexModels } from "./model.ts";

/** Returns the label of the account that Codex is signed in with, without its email address. */
const signInOf = (response: Schema.Json): Option.Option<SignInLabel> =>
  Schema.decodeUnknownOption(AccountResponse)(response).pipe(
    Option.flatMap(({ account }) => Option.fromNullishOr(account)),
    Option.flatMap(({ type, planType }) =>
      type === "apiKey"
        ? Option.some(API_KEY_SIGN_IN)
        : type === "chatgpt"
          ? Option.some(
              planLabel(
                "ChatGPT",
                planType === undefined || planType === "unknown" ? "" : planType,
              ),
            )
          : Option.none(),
    ),
  );

/**
 * Reports the member's Codex: its version, the account that it is signed in with, and the models
 * that it offers. It starts an app server without a thread, so no model is called.
 */
export const codexInspection = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const appServer = yield* CodexAppServer;
  const check = Effect.fn("CodexRuntime.inspectAccount")(function* (target: ProbeTarget) {
    const client: CodexClient = {
      cwd: WorkingDirectory.make(target.environment["HOME"] ?? "/"),
      sessionId: Option.none(),
      environment: target.environment,
      host: target.host,
      confined: true,
    };
    const connection = yield* appServer.open(client);
    yield* initializeCodex(connection);
    const account = yield* connection.request("launch", "account/read", { refreshToken: false });
    const signIn = signInOf(account);
    if (Option.isNone(signIn)) return signedOut;
    const listed = yield* listCodexModels(connection, client);
    return {
      signIn,
      models: listed
        .filter(({ hidden }) => hidden !== true)
        .map(({ id, displayName }) =>
          OfferedModel.make({ id: ModelId.make(id), label: displayName ?? id }),
        ),
    };
  }, Effect.scoped);
  return (target: ProbeTarget) =>
    inspectHarness(codex, target, check(target)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
});
