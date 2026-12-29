import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { EndpointName, SessionTokensUpdated, TokenCount } from "@usine/core/agent/session";
import { Effect, Option, Schema } from "effect";
import type { HostLoginLock } from "../../runtime.ts";
import { parentFields, resolvedSession } from "../adapter.ts";
import { CompletionReply, type CompletionRequest } from "../completion.ts";
import { apiKeys } from "../pool.ts";
import { antigravityHostLoginEnvironment } from "./acp-server.ts";
import { AcpTokenUsage, extractUsage, failAntigravityTurn } from "./codec.ts";
import type { AntigravityAcpServer } from "./connection.ts";
import { antigravity } from "./descriptor.ts";
import { isGeminiApiKeyRoute, resolveAntigravityPool } from "./model.ts";

/** Structured JSON payload emitted by `agy --no-server -p --output-format json --json-schema`. */
const PrintJsonResult = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  response: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.String),
  structured_output: Schema.optionalKey(Schema.Json),
  is_error: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(AcpTokenUsage),
  input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  thinking_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_tokens: Schema.optionalKey(Schema.Finite),
  cache_write_tokens: Schema.optionalKey(Schema.Finite),
  cached_tokens: Schema.optionalKey(Schema.Finite),
  total_tokens: Schema.optionalKey(Schema.Finite),
});

const decodePrintJson = Schema.decodeUnknownOption(Schema.fromJsonString(PrintJsonResult));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/**
 * Runs a structured completion via headless `agy --no-server --mode plan -p --output-format json
 * --json-schema`. Enforces the output schema directly on the Gemini response without granting
 * write or shell auto-approval.
 */
export const antigravityCompletion = (
  server: AntigravityAcpServer["Service"],
  logins: HostLoginLock["Service"],
) =>
  Effect.fn("AntigravityRuntime.complete")(function* ({
    spec,
    prompt,
    schema,
    spent,
  }: CompletionRequest) {
    yield* Effect.annotateCurrentSpan({
      agent: spec.session.agent,
      effort: spec.session.brain.effort,
      harness: spec.session.brain.harness,
      model: spec.session.brain.model,
      ...parentFields(spec.session),
      sessionId: spec.session.id,
    });
    yield* Effect.logInfo("Starting Antigravity structured completion");
    const hostLogin = !isGeminiApiKeyRoute(spec);
    const modelProvider = hostLogin ? ("default" as const) : ("gemini" as const);
    const pool = resolveAntigravityPool(spec);
    const session = resolvedSession(spec.session, {
      brain: BrainSpec.make({
        harness: Harness.make("antigravity"),
        model: spec.session.brain.model,
        effort: spec.session.brain.effort,
      }),
      pool: Option.some(pool),
      endpoint: pool === apiKeys.id ? Option.some(EndpointName.make("google")) : Option.none(),
    });
    const jsonSchema = yield* encodeJson(schema).pipe(Effect.orDie);
    const runPrint = server.runPrint({
      cwd: spec.cwd,
      sessionId: Option.some(spec.session.id),
      environment: hostLogin ? antigravityHostLoginEnvironment(spec.environment) : spec.environment,
      host: spec.host,
      model: spec.session.brain.model,
      effort: spec.session.brain.effort,
      prompt,
      jsonSchema,
      modelProvider,
    });
    const output = yield* hostLogin
      ? logins.withLock(antigravity.id, spec.worker, spec.machine)(runPrint)
      : runPrint;

    const trimmed = output.stdout.trim();
    const parsed = decodePrintJson(trimmed);
    if (Option.isSome(parsed)) {
      const data = parsed.value;
      const metered = extractUsage(data.usage ?? data, spec.session.brain.model);
      yield* spent(
        SessionTokensUpdated.make({
          session,
          totalTokens: metered.totalTokens,
          breakdown: metered.breakdown,
          longContext: metered.longContext,
          costUsd: metered.costUsd,
        }),
      );
      const statusFailed = data.status !== undefined && data.status !== "SUCCESS";
      if (data.is_error === true || statusFailed || output.exitCode !== 0) {
        const message =
          data.error ??
          data.response ??
          data.result ??
          (output.stderr.trim() || `Antigravity completion exited with status ${output.exitCode}`);
        yield* Effect.logWarning("Antigravity structured completion failed", {
          sessionId: session.id,
          exitCode: output.exitCode,
          status: data.status,
        });
        return yield* failAntigravityTurn(session.id, spec.session.brain.model, pool, message);
      }
      if (data.structured_output !== undefined) {
        return CompletionReply.Value({ value: data.structured_output });
      }
      const responseText = data.response ?? data.result;
      if (responseText !== undefined && responseText.trim().length > 0) {
        return CompletionReply.Answer({ text: responseText.trim() });
      }
      yield* Effect.logWarning("Antigravity structured completion returned no answer", {
        sessionId: session.id,
      });
      return CompletionReply.Missing({
        message: "Antigravity finished the completion without an answer",
      });
    }

    yield* spent(SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(0) }));
    if (output.exitCode !== 0) {
      const message =
        output.stderr.trim() ||
        trimmed ||
        `Antigravity completion exited with status ${output.exitCode}`;
      yield* Effect.logWarning("Antigravity structured completion exited with non-zero status", {
        sessionId: session.id,
        exitCode: output.exitCode,
      });
      return yield* failAntigravityTurn(session.id, spec.session.brain.model, pool, message);
    }
    if (trimmed.length === 0) {
      yield* Effect.logWarning("Antigravity structured completion produced empty stdout", {
        sessionId: session.id,
      });
      return CompletionReply.Missing({
        message: "Antigravity finished the completion without output",
      });
    }
    yield* Effect.logDebug("Antigravity completion returned raw JSON without an envelope", {
      sessionId: session.id,
    });
    return CompletionReply.Answer({ text: trimmed });
  });
