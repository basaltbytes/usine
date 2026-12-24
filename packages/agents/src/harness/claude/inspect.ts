import { ModelId } from "@usine/core/agent/brain";
import { API_KEY_SIGN_IN, OfferedModel, type SignInLabel } from "@usine/core/computer";
import { Effect, Option } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { probeOutput } from "../../preflight/command.ts";
import { HostLoginLock } from "../../runtime.ts";
import { inspectHarness, planLabel, signedOut } from "../inspect.ts";
import type { ProbeTarget } from "../runtime.ts";
import { claude } from "./descriptor.ts";
import { processEnvironment } from "./options.ts";
import { authStatus, decodeClaudeAuthentication } from "./preflight.ts";
import { AsyncInput, ClaudeSdk } from "./sdk.ts";

/**
 * Reports the member's Claude Code: its version, its stored sign-in, and the models that it
 * lists. It starts Claude Code without a message, so no model is called.
 */
export const claudeInspection = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const logins = yield* HostLoginLock;
  const sdk = yield* ClaudeSdk;

  const signIn = Effect.fn("ClaudeRuntime.inspectSignIn")(function* (target: ProbeTarget) {
    const { stdout } = yield* probeOutput(
      target.host,
      target.environment,
      claude.id,
      "login",
      "claude",
      authStatus(target.placement),
    );
    return decodeClaudeAuthentication(stdout).pipe(
      Option.filter(({ loggedIn, apiProvider }) => loggedIn && apiProvider === "firstParty"),
      Option.map(({ authMethod, subscriptionType }): SignInLabel =>
        authMethod === "api_key" ? API_KEY_SIGN_IN : planLabel("Claude", subscriptionType ?? ""),
      ),
    );
  });
  const models = Effect.fn("ClaudeRuntime.inspectModels")(function* (target: ProbeTarget) {
    const query = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const input = new AsyncInput();
        const opened = sdk.open(
          input,
          {
            cwd: target.environment["HOME"] ?? "/",
            env: processEnvironment(target.placement, target.environment),
            settingSources: [],
            tools: [],
            strictMcpConfig: true,
            persistSession: false,
            pathToClaudeCodeExecutable: "claude",
          },
          [],
        );
        return { input, opened };
      }),
      ({ input, opened }) =>
        Effect.sync(() => {
          input.end();
          opened.close();
        }),
    );
    const listed = yield* Effect.tryPromise({
      try: () => query.opened.supportedModels(),
      catch: () => ({ message: "Claude Code listed no models" }),
    });
    return listed.map(({ value, displayName }) =>
      OfferedModel.make({ id: ModelId.make(value), label: displayName ?? value }),
    );
  }, Effect.scoped);

  return (target: ProbeTarget) =>
    inspectHarness(
      claude,
      target,
      Effect.gen(function* () {
        const label = yield* signIn(target);
        return Option.isNone(label) ? signedOut : { signIn: label, models: yield* models(target) };
      }).pipe(logins.withLock(claude.id, target.worker, target.machine)),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
});
