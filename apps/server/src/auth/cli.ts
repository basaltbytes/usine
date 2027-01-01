import { AuthApi } from "@usine/api/auth";
import { browserSignIn } from "./browser.ts";
import { localUrl } from "../deployment.ts";
import { instanceFiles, readRecord } from "../instance/record.ts";
import type { InstanceDirectory } from "@usine/core/instance";
import { plainText } from "@usine/core/message";
import { type Brand, Clock, Config, Console, Effect, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { installedApiContract } from "../api-package.ts";
import type { SignInCommand } from "../cli.ts";
import { ApiVersionHeader } from "@usine/api/versions";
import { readAdminToken } from "./local.ts";

/**
 * `usine sign-in` failed: the instance record is unreadable, no instance runs in the folder, the
 * instance refused a request with the API error `code`, GitHub asks to slow down, the instance
 * can't be reached, or the device sign-in expired.
 */
export class SignInError extends Schema.TaggedError<
  SignInError,
  Brand.Brand<"@usine/server/auth/cli/SignInError">
>("@usine/server/SignInError")("SignInError", {
  reason: Schema.Literals([
    "record_unreadable",
    "not_running",
    "refused",
    "slow_down",
    "unreachable",
    "expired",
  ]),
  /** The code of the instance's refusal, or `None` for another reason or an older instance. */
  code: Schema.Option(Schema.String),
  /** What to tell the operator. */
  message: Schema.String,
}) {}

// A refusal of the instance is `{ code, data, message }`; an older instance answered
// `{ error, message }`.
const decodeRefusal = Schema.decodeUnknownEffect(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
);

export const signIn = Effect.fn("Cli.signIn")(function* (
  directory: InstanceDirectory,
  command: SignInCommand,
) {
  const record =
    command.action === "link" || command.local
      ? yield* readRecord(instanceFiles(directory)).pipe(
          Effect.mapError(() =>
            SignInError.make({
              reason: "record_unreadable",
              code: Option.none(),
              message: "Could not read the running instance record. Restart usine up.",
            }),
          ),
        )
      : Option.none();
  const origin = Option.match(record, {
    onNone: () => command.origin,
    onSome: ({ launch }) => localUrl(launch),
  });
  const client = yield* HttpClient.HttpClient;
  const contract = yield* installedApiContract();
  const refused = (path: string, response: HttpClientResponse.HttpClientResponse) =>
    path === AuthApi.endpoints.pollDevice.path && response.status === 429
      ? Effect.fail(
          SignInError.make({
            reason: "slow_down",
            code: Option.none(),
            message: "Wait before checking device sign-in again.",
          }),
        )
      : response.json.pipe(
          Effect.flatMap(decodeRefusal),
          Effect.flatMap(({ code, message }) =>
            SignInError.make({
              reason: "refused",
              code: Option.fromUndefinedOr(code),
              message:
                code === "auth.github_sign_in_off"
                  ? plainText(message) + " Run usine sign-in --browser to use a sign-in link."
                  : plainText(message),
            }),
          ),
        );
  const request = <A, I>(
    path: string,
    payload: Readonly<Record<string, string>>,
    schema: Schema.Codec<A, I>,
    token?: Redacted.Redacted<string>,
  ) => {
    const outgoing = HttpClientRequest.post(`${origin}${path}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(payload),
      HttpClientRequest.setHeader(ApiVersionHeader, contract),
    );
    return client
      .execute(
        token === undefined
          ? outgoing
          : HttpClientRequest.setHeader(
              outgoing,
              "authorization",
              `Bearer ${Redacted.value(token)}`,
            ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.status >= 400
            ? refused(path, response)
            : HttpClientResponse.schemaBodyJson(schema)(response),
        ),
        Effect.timeout("20 seconds"),
        Effect.mapError((error) =>
          Schema.is(SignInError)(error)
            ? error
            : SignInError.make({
                reason: "unreachable",
                code: Option.none(),
                message:
                  "Sign-in failed. Check the instance URL and GitHub App user authorization settings.",
              }),
        ),
      );
  };
  if (command.action === "link") {
    const token = yield* readAdminToken(directory).pipe(
      Effect.catchIf(
        ({ problem }) => problem === "missing" && Option.isNone(record),
        () =>
          Effect.logDebug("No admin token and no instance record in the folder", {
            directory,
          }).pipe(
            Effect.andThen(
              SignInError.make({
                reason: "not_running",
                code: Option.none(),
                message: "usine is not running here. Start it with usine up.",
              }),
            ),
          ),
      ),
    );
    const { url } = yield* request(
      AuthApi.endpoints.link.path,
      {},
      Schema.Struct({ url: Schema.String }),
      token,
    );
    return yield* Console.log(url);
  }
  let browser = command.action === "browser";
  if (command.action === "auto") {
    const present = (key: string) =>
      Config.option(Config.String(key)).pipe(Effect.orDie, Effect.map(Option.isSome));
    const [ssh, tty, display, wayland] = yield* Effect.all([
      present("SSH_CONNECTION"),
      present("SSH_TTY"),
      present("DISPLAY"),
      present("WAYLAND_DISPLAY"),
    ]);
    browser = !ssh && !tty && (process.platform !== "linux" || display || wayland);
    yield* Console.log(
      browser
        ? "Using browser sign-in. Use --code for code entry."
        : "Using code entry. Use --browser for browser sign-in.",
    );
  }
  if (browser) {
    // The browser posts to the public origin even when the CLI can call the listener directly.
    const publicOrigin = Option.getOrElse(
      Option.flatMap(record, ({ launch }) => launch.origin),
      () => origin,
    );
    const result = yield* browserSignIn(publicOrigin, request).pipe(
      Effect.scoped,
      Effect.mapError((error) =>
        Schema.is(SignInError)(error)
          ? error
          : SignInError.make({
              reason: "unreachable",
              code: Option.none(),
              message:
                error._tag === "TimeoutError"
                  ? "Browser sign-in expired. Run usine sign-in again."
                  : "Could not listen for the browser return on 127.0.0.1.",
            }),
      ),
    );
    if (Option.isNone(result))
      return yield* SignInError.make({
        reason: "refused",
        code: Option.none(),
        message: "Sign-in was denied.",
      });
    return yield* Console.log(
      `Instance token (shown once):\n${result.value}\nSend it as Authorization: Bearer <token>.`,
    );
  }
  const started = yield* request(
    AuthApi.endpoints.device.path,
    { name: "usine CLI" },
    Schema.Struct({
      id: Schema.String,
      userCode: Schema.String,
      verificationUri: Schema.String,
      interval: Schema.Finite,
    }),
  );
  yield* Console.log(`Open ${started.verificationUri} and enter ${started.userCode}.`);
  const deadline = (yield* Clock.currentTimeMillis) + 15 * 60_000;
  let interval = started.interval;
  while ((yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep(`${interval} seconds`);
    const response = yield* request(
      AuthApi.endpoints.pollDevice.path,
      { id: started.id },
      Schema.Union([
        Schema.Struct({ pending: Schema.Literal(true) }),
        Schema.Struct({ token: Schema.String }),
      ]),
    ).pipe(
      Effect.catchIf(
        (error) => error.reason === "slow_down",
        () => {
          interval += 5;
          return Effect.logInfo("GitHub device polling slowed", { interval }).pipe(
            Effect.as({ pending: true } as const),
          );
        },
      ),
    );
    if ("pending" in response) continue;
    yield* Console.log(
      `Instance token (shown once):\n${response.token}\nSend it as Authorization: Bearer <token>.`,
    );
    return;
  }
  return yield* SignInError.make({
    reason: "expired",
    code: Option.none(),
    message: "Device sign-in expired. Run usine sign-in again.",
  });
});
