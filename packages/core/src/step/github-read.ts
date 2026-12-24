import { type Brand, Duration, Effect, type Predicate, Schema } from "effect";
import { retryTransient } from "../retry.ts";
import type { HarvestSpec } from "./harvest.ts";

/**
 * A function that runs a read-only `git` or `gh` command in the checkout and returns its
 * stdout lines. Fails with `E` on a non-zero exit.
 */
export type HarvestCommand<E> = (
  command: "git" | "gh",
  args: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<string>, E>;

/** An error for invalid `git` or GitHub output, or for Attempt windows that can't be read. */
export class HarvestError extends Schema.TaggedError<
  HarvestError,
  Brand.Brand<"@usine/core/step/harvest/HarvestError">
>(
  // Stryker disable next-line StringLiteral: The identifier only names the schema. The fields validate the error.
  "@usine/core/HarvestError",
)("HarvestError", {
  /** The source of the invalid output or failed window read. */
  stage: Schema.Literals(["git", "github", "windows"]),
  /** The diagnostic describing which harvest input could not be read. */
  message: Schema.NonEmptyString,
  /** The original decoding or storage failure preserved for diagnosis. */
  cause: Schema.Defect(),
}) {}

/** A `git` or `gh` failure from the runner, or invalid output from either. */
export type ReadError = { readonly _tag: string; readonly message: string };

/** Runs a `gh` command and decodes its output. Fails with a `github` `HarvestError` if the output is invalid. */
export const askGitHub = <A, E, D>(
  run: HarvestCommand<E>,
  args: ReadonlyArray<string>,
  decode: (output: string) => Effect.Effect<A, D>,
  what: string,
) =>
  run("gh", args).pipe(
    Effect.flatMap((lines) =>
      decode(lines.join("\n")).pipe(
        Effect.mapError((cause) =>
          HarvestError.make({
            stage: "github",
            message: `GitHub returned invalid ${what}`,
            cause,
          }),
        ),
      ),
    ),
  );

/** Accepts every failed read or invalid output for a retry. */
export const everyFailure: Predicate.Predicate<unknown> = () => true;

/**
 * Runs a `gh` read and decodes its output. Retries a failed read or invalid output that
 * `retryable` accepts on the polling reads' schedule and logs each retry.
 */
export const readGitHub = <A, E extends ReadError, D>(
  spec: Pick<HarvestSpec, "attemptId" | "repository">,
  run: HarvestCommand<E>,
  args: ReadonlyArray<string>,
  decode: (output: string) => Effect.Effect<A, D>,
  what: string,
  retryable: Predicate.Predicate<E | HarvestError>,
) =>
  askGitHub(run, args, decode, what).pipe(
    retryTransient(retryable, ({ error, retry, delay }) =>
      Effect.logWarning(`Could not read ${what} on GitHub; retrying`, {
        attemptId: spec.attemptId,
        repository: spec.repository,
        errorTag: error._tag,
        message: error.message,
        retry,
        delayMs: Duration.toMillis(delay),
      }),
    ),
  );
