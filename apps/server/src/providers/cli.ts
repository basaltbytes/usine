import { localUrl } from "../deployment.ts";
import { selectProvider } from "@usine/core/agent/provider";
import { InstanceDirectory } from "@usine/core/instance";
import { ProviderLoginView, ProviderStatus, type ProviderTarget } from "@usine/api/providers";
import { plainText } from "@usine/core/message";
import { type Brand, Console, Effect, Option, Redacted, Schema } from "effect";
import { Prompt } from "effect/cli";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { instanceFiles, readRecord } from "../instance/record.ts";
import { readAdminToken } from "../auth/local.ts";
import { installedApiContract } from "../api-package.ts";
import type { ProviderCommand } from "../cli.ts";
import { ApiVersionHeader } from "@usine/api/versions";
import { listedSelectors } from "./selectors.ts";

/** Why `usine login` or `usine logout` connected or disconnected nothing. */
const ProviderCommandReason = Schema.Literals([
  "not_running",
  "refused",
  "unreachable",
  "unknown_target",
  "unknown_provider",
  "unavailable",
  "no_api_key",
  "api_key_required",
  "login_failed",
  "cancelled",
]);

/** `usine login` or `usine logout` connected or disconnected nothing, for `reason`. */
export class ProviderCommandError extends Schema.TaggedError<
  ProviderCommandError,
  Brand.Brand<"@usine/server/providers/cli/ProviderCommandError">
>("@usine/server/ProviderCommandError")("ProviderCommandError", {
  reason: ProviderCommandReason,
  /** What to tell the operator. */
  message: Schema.String,
}) {}

const failed = (reason: ProviderCommandError["reason"], message: string) =>
  ProviderCommandError.make({ reason, message });

// A refusal of the instance is `{ code, data, message }`; an older instance answered
// `{ error, message }`.
const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
);

/** Describes each provider by the names it takes and the credentials it accepts. */
const choices = (providers: ProviderTarget["providers"]) =>
  providers
    .map(({ id, label, accepts }) => {
      const names = accepts.login === null ? id : `${id} or ${accepts.login}`;
      const kinds = [
        ...(accepts.login === null ? [] : ["a subscription"]),
        ...(accepts.apiKey ? ["an API key with --api-key"] : []),
      ];
      return `${names} (${label}: ${kinds.join(", or ")})`;
    })
    .join("; ");

export const providerCommand = Effect.fn("Cli.providerLogin")(function* (
  directory: InstanceDirectory,
  command: ProviderCommand,
) {
  const record = yield* readRecord(instanceFiles(directory)).pipe(
    Effect.mapError(() =>
      failed("not_running", "Could not read the instance record. Start usine up first."),
    ),
  );
  if (Option.isNone(record))
    return yield* failed("not_running", "Start usine up before connecting a provider.");
  const origin = localUrl(record.value.launch);
  const token = yield* readAdminToken(directory);
  const contract = yield* installedApiContract();
  const client = yield* HttpClient.HttpClient;
  /** Fails with the instance's refusal of a request, as the plain text of its sentence and its code. */
  const refused = (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(
      Effect.flatMap(decodeRefusal),
      Effect.flatMap(({ code, message }) =>
        failed(
          "refused",
          code === undefined ? plainText(message) : `${plainText(message)} (${code})`,
        ),
      ),
    );
  const request = <A, I>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    schema: Schema.Codec<A, I>,
    body?: Readonly<Record<string, string>>,
  ) => {
    const outgoing = HttpClientRequest.make(method)(`${origin}${path}`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setHeader(ApiVersionHeader, contract),
    );
    return client
      .execute(body === undefined ? outgoing : HttpClientRequest.bodyJsonUnsafe(outgoing, body))
      .pipe(
        Effect.flatMap((response) =>
          response.status >= 400
            ? refused(response)
            : HttpClientResponse.schemaBodyJson(schema)(response),
        ),
        Effect.timeout("45 seconds"),
        Effect.mapError((error) =>
          Schema.is(ProviderCommandError)(error)
            ? error
            : failed(
                "unreachable",
                "Provider connection failed. Check the instance and gateway service logs, then try again.",
              ),
        ),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
  };
  const status = yield* request("GET", "/api/providers", ProviderStatus);
  const targetName = Option.getOrNull(command.target);
  const targets =
    targetName === null
      ? status.targets
      : status.targets.filter(({ target }) => target === targetName);
  const target = targets[0];
  if (target === undefined && targetName !== null)
    return yield* failed(
      "unknown_target",
      `This instance has no destination ${targetName}. Choose ${status.targets.map(({ target }) => target).join(", ")}.`,
    );
  if (targets.length !== 1 || target === undefined)
    return yield* failed(
      "unknown_target",
      "Choose one destination with --target <gateway SSH destination>. Run this command once for each gateway.",
    );
  if ("error" in target) return yield* failed("unavailable", `${target.label}: ${target.error}`);
  const selected = selectProvider(target.providers, command.provider, listedSelectors);
  if (Option.isNone(selected))
    return yield* failed(
      "unknown_provider",
      `${target.label} has no provider ${command.provider}. Choose ${choices(target.providers)}.`,
    );
  const connection = selected.value;
  // An unreadable status blocks only a sign-in, so a key or a logout can replace a broken credential.
  if ("error" in connection && command.action === "login" && command.mode === "subscription")
    return yield* failed("unavailable", `${target.label}: ${connection.error}`);
  const body = { target: target.target, provider: connection.provider };
  const ok = Schema.Struct({ ok: Schema.Boolean });
  if (command.action === "logout") {
    yield* request("POST", "/api/providers/disconnect", ok, body);
    return yield* Console.log(`Disconnected ${command.provider} from ${target.label}.`);
  }
  if (command.mode === "api-key") {
    if (!connection.accepts.apiKey)
      return yield* failed("no_api_key", `${connection.label} doesn't take an API key.`);
    const key = yield* Prompt.run(Prompt.Password({ message: "API key" })).pipe(
      Effect.mapError(() => failed("cancelled", "API key entry cancelled.")),
    );
    yield* request("PUT", "/api/providers/key", ok, { ...body, key: Redacted.value(key) });
    return yield* Console.log(`Connected ${command.provider} on ${target.label}.`);
  }
  const signIn = connection.accepts.login;
  if (signIn === null)
    return yield* failed(
      "api_key_required",
      `${connection.label} takes an API key. Run usine login ${command.provider} --api-key.`,
    );
  const started = yield* request("POST", "/api/providers/login", ProviderLoginView, {
    target: target.target,
    provider: signIn,
  });
  const cancel = request("DELETE", `/api/providers/login/${started.id}`, ok).pipe(
    Effect.tapError(() =>
      Effect.logWarning("Could not cancel the provider login", { loginId: started.id }),
    ),
    Effect.ignore,
  );
  yield* Effect.gen(function* () {
    let prompted = false;
    while (true) {
      const current = yield* request("GET", "/api/providers", ProviderStatus);
      const login = current.logins.find(({ id }) => id === started.id);
      if (login === undefined)
        return yield* failed("login_failed", "The login ended. Try connecting again.");
      const state = login.state;
      if (state.status === "connected")
        return yield* Console.log(`Connected ${command.provider} on ${target.label}.`);
      if (state.status === "failed") return yield* failed("login_failed", state.message);
      if (state.status === "cancelled")
        return yield* failed("cancelled", "Provider sign-in cancelled.");
      if (state.status === "authorizing" && !prompted) {
        prompted = true;
        yield* Console.log(
          `Open ${state.url}${state.code === null ? "." : ` and enter ${state.code}.`}`,
        );
        if (signIn === "claude") {
          yield* Console.log("Paste the code from Claude, then press Enter:");
          const code = yield* Prompt.run(
            Prompt.Password({ message: "Claude authorization code" }),
          ).pipe(Effect.mapError(() => failed("cancelled", "Code entry cancelled.")));
          yield* request("POST", "/api/providers/code", ok, {
            id: started.id,
            code: Redacted.value(code),
          });
        }
      }
      yield* Effect.sleep("2 seconds");
    }
  }).pipe(
    Effect.onInterrupt(() => cancel),
    Effect.onError(() => cancel),
  );
});
