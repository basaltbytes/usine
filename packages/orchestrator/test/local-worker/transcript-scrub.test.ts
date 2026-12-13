// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { TextOutput } from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { jsonKey } from "@usine/core/json-key";
import { type StubParent, stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { observationLayer } from "@usine/engine/local-sqlite";
import { RunReader } from "@usine/engine/run-reader";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { Effect, FileSystem, Option } from "effect";
import { readTranscript } from "../../src/operator/projection.ts";
import { ColdTranscriptRequest } from "@usine/api/transcript";
import { LIVE_TEST_TIMEOUT, TOKEN, submission, waitFor, withLocalEngine } from "./support.ts";

describe("transcript scrubbing", () => {
  it.live(
    "keeps the Attempt's token out of the stored transcript, the run detail's transcript, and the result",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The parent prints the token, as `cat $USINE_GITHUB_TOKEN_FILE` or `gh auth token` would.
        const leaksToken: StubParent = ({ request, emit, session }) =>
          Effect.gen(function* () {
            const file = request.environment["USINE_GITHUB_TOKEN_FILE"];
            if (file === undefined) return yield* Effect.die("no token file");
            const token = yield* fs.readFileString(file).pipe(Effect.orDie);
            yield* emit(
              AttemptChannel.SessionEvent.make({
                event: TextOutput.make({ session, text: `The token is ${token}.` }),
              }),
            );
            return `Done; the token was ${token}.`;
          });
        return yield* withLocalEngine(
          { attemptRuntime: stubAttemptRuntime(new StubStorage(), leaksToken) },
          ({ engine, instance }) =>
            Effect.gen(function* () {
              const accepted = yield* engine.submit(submission(1));
              assert(accepted._tag === "Claimed");
              const snapshot = yield* waitFor(engine, accepted.runId, "Succeeded");
              const [attempt] = snapshot.attempts;
              assert(attempt !== undefined);
              const transcript = yield* engine.transcript(
                TranscriptAllQuery.make({ attemptId: attempt.id }),
              );
              const stored = jsonKey(transcript);
              assert.notInclude(stored, TOKEN);
              assert.include(stored, "The token is [REDACTED].");
              assert(Option.isSome(snapshot.step.result));
              assert.strictEqual(
                snapshot.step.result.value.message,
                "Done; the token was [REDACTED].",
              );
              // The run detail reads the same store.
              const detail = yield* Effect.gen(function* () {
                const reader = yield* RunReader;
                const current = yield* reader.inspect(accepted.runId);
                return yield* readTranscript(reader, current, ColdTranscriptRequest.make());
              }).pipe(Effect.provide(observationLayer(instance)));
              assert.notInclude(jsonKey(detail.events), TOKEN);
              assert.include(jsonKey(detail.events), "[REDACTED]");
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    LIVE_TEST_TIMEOUT,
  );
});
