import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import {
  AccountResponse,
  AgentMessageItem,
  ModelListResponse,
  ThreadStartResponse,
  ThreadResumeResponse,
  TurnStartResponse,
  TurnCompleted,
  ToolItem,
  ItemNotification,
  RateLimitsUpdated,
  CodexTokenUsage,
  UserMessageItem,
  isTurnStatus,
  isToolStatus,
  isApprovalToolStatus,
  isMessagePhase,
  isAuthMode,
  isCodexErrorCode,
  replaces,
} from "../src/protocol/codex/codex.ts";
import { CODEX_PROTOCOL } from "../src/protocol/codex/version.ts";
import { CODEX_CLI_VERSION, codex } from "../src/harness/codex/descriptor.ts";
import { unsupportedCodexVersion } from "../src/harness/codex/preflight.ts";
import {
  AccountRateLimitsUpdatedNotification,
  AgentMessageThreadItem,
  GetAccountResponse,
  ImageGenerationThreadItem,
  PlanTypeValues,
  SpendControlUnitValues,
  ThreadTokenUsageUpdatedNotification,
  TurnCompletedNotification,
} from "../src/protocol/codex/generated.ts";
import { UsageCount } from "../src/protocol/count.ts";
import { expectTypeOf } from "vitest";

describe("generated Codex protocol selections", () => {
  it("requires replacements to accept the generated field's encoded type and nullability", () => {
    // @ts-expect-error A numeric replacement cannot decode a generated string field.
    replaces(Schema.String, Schema.Finite);
    // @ts-expect-error A replacement must preserve the generated field's null values.
    replaces(Schema.NullOr(Schema.String), Schema.String);

    expect(replaces(Schema.String, Schema.NonEmptyString)).toBe(Schema.NonEmptyString);
    const nullable = Schema.NullOr(Schema.String);
    expect(replaces(Schema.NullOr(Schema.NonEmptyString), nullable)).toBe(nullable);
  });

  it("requires replacements to preserve optional generated keys", () => {
    // @ts-expect-error A required replacement cannot decode an absent generated key.
    replaces(Schema.optionalKey(Schema.String), Schema.String);
    const count =
      ThreadTokenUsageUpdatedNotification.fields.tokenUsage.fields.total.fields
        .cacheWriteInputTokens;
    // @ts-expect-error The upstream token count key is optional.
    replaces(count, UsageCount);

    const optional = Schema.optionalKey(Schema.String);
    expect(replaces(Schema.optionalKey(Schema.NonEmptyString), optional)).toBe(optional);
  });

  it("restricts comparison targets to generated enum values while allowing unknown input", () => {
    expectTypeOf<"waitingForInput">().not.toExtend<Parameters<typeof isTurnStatus>[1]>();
    expectTypeOf<Parameters<typeof isToolStatus>[1]>().toEqualTypeOf<
      "inProgress" | "completed" | "failed"
    >();
    expectTypeOf<Parameters<typeof isApprovalToolStatus>[1]>().toEqualTypeOf<
      "inProgress" | "completed" | "failed" | "declined"
    >();
    expectTypeOf<"serverOverloaded" | "other">().toExtend<Parameters<typeof isCodexErrorCode>[1]>();
    expectTypeOf<"futureCode">().not.toExtend<Parameters<typeof isCodexErrorCode>[1]>();
    expectTypeOf<"new_phase">().not.toExtend<Parameters<typeof isMessagePhase>[1]>();
    expectTypeOf<"new_auth">().not.toExtend<Parameters<typeof isAuthMode>[1]>();
    expect(isTurnStatus("waitingForInput", "completed")).toBe(false);
    expect(isTurnStatus("completed", "completed")).toBe(true);
    expect(isToolStatus(undefined, "failed")).toBe(false);
    expect(isApprovalToolStatus("declined", "declined")).toBe(true);
    expect(isCodexErrorCode("futureCode", "other")).toBe(false);
    expect(isMessagePhase("new_phase", "final_answer")).toBe(false);
    expect(isMessagePhase("final_answer", "final_answer")).toBe(true);
    expect(isAuthMode(null, "chatgpt")).toBe(false);
    expect(isAuthMode("chatgpt", "chatgpt")).toBe(true);
  });

  it.effect("requires comparison inputs to be strings rather than whole protocol objects", () =>
    Effect.gen(function* () {
      const item = yield* Schema.decodeEffect(ToolItem)({
        type: "commandExecution",
        id: "command",
        status: "failed",
      });
      const { turn } = yield* Schema.decodeEffect(TurnCompleted)({
        turn: {
          id: "turn",
          status: "failed",
          error: { message: "Failed", codexErrorInfo: "other" },
        },
      });
      // @ts-expect-error Compare the item's status, not the item object.
      isToolStatus(item, "failed");
      // @ts-expect-error Compare the narrowed error code, not the error object.
      isCodexErrorCode(turn.error, "other");
    }),
  );

  it.effect("accepts responses that omit keys the upstream protocol marks optional", () =>
    Effect.gen(function* () {
      const models = yield* Schema.decodeEffect(ModelListResponse)({ data: [] });
      expect(models).toEqual({ data: [] });
      const started = yield* Schema.decodeEffect(ThreadStartResponse)({
        modelProvider: "openai",
        thread: { id: "thread" },
        model: "gpt-5.6-terra",
      });
      expect(started.thread.id).toBe("thread");
      const completion = yield* Schema.decodeEffect(TurnCompleted)({
        turn: { id: "turn", status: "completed" },
      });
      expect(completion.turn.error).toBeUndefined();
      const account = yield* Schema.decodeEffect(AccountResponse)({
        requiresOpenaiAuth: true,
      });
      expect(account.account).toBeUndefined();
      const usage = yield* Schema.decodeEffect(CodexTokenUsage)({
        threadId: "thread",
        tokenUsage: {
          total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 1 },
          last: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 1 },
        },
      });
      expect(usage.tokenUsage.total.cacheWriteInputTokens).toBeUndefined();
    }),
  );

  it.effect("decodes new enum members in saved turns and assistant messages", () =>
    Effect.gen(function* () {
      const response = yield* Schema.decodeEffect(ThreadResumeResponse)({
        modelProvider: "openai",
        thread: {
          id: "saved-thread",
          turns: [
            {
              id: "saved-turn",
              status: "waitingForInput",
              items: [
                { type: "agentMessage", id: "message", text: "Waiting", phase: "new_phase" },
                { type: "commandExecution", id: "command", status: "waitingForApproval" },
                { type: "futureItem", payload: { anything: true } },
              ],
            },
          ],
        },
      });
      expect(response.thread.turns[0]?.status).toBe("waitingForInput");
      const items = response.thread.turns[0]?.items ?? [];
      expect(items.filter(Schema.is(AgentMessageItem))[0]?.phase).toBe("new_phase");
      expect(items.filter(Schema.is(ToolItem))[0]?.status).toBe("waitingForApproval");
      expect(items.at(-1)).toEqual({ type: "futureItem", payload: { anything: true } });
      expect(Schema.is(ToolItem)({ type: "futureTool", id: "tool" })).toBe(false);
    }),
  );

  it.effect("decodes completion statuses without discarding new error variants", () =>
    Effect.gen(function* () {
      const completion = yield* Schema.decodeEffect(TurnCompleted)({
        turn: {
          id: "turn",
          status: "cancelled",
          error: {
            message: "cancelled",
            codexErrorInfo: { futureError: { httpStatusCode: 503 } },
          },
        },
      });
      expect(completion.turn.status).toBe("cancelled");
      expect(completion.turn.error?.codexErrorInfo).toEqual({
        futureError: { httpStatusCode: 503 },
      });
    }),
  );

  it.effect("validates selected fields while allowing unused response fields", () =>
    Effect.gen(function* () {
      const started = yield* Schema.decodeUnknownEffect(TurnStartResponse)({
        turn: { id: "turn", newField: true },
      });
      expect(started).toEqual({ turn: { id: "turn" } });
      expect(Schema.is(TurnStartResponse)({ turn: { id: "" } })).toBe(false);
      expect(Schema.is(TurnStartResponse)({ turn: { id: 123 } })).toBe(false);
      const notification = yield* Schema.decodeEffect(ItemNotification)({
        threadId: "thread",
        turnId: "turn",
        item: { type: "futureItem" },
      });
      expect(notification.item).toEqual({ type: "futureItem" });
    }),
  );

  it.effect("retains sparse rate windows and usage count validation", () =>
    Effect.gen(function* () {
      const rates = yield* Schema.decodeEffect(RateLimitsUpdated)({
        rateLimits: { primary: { usedPercent: 25 } },
      });
      expect(rates).toEqual({ rateLimits: { primary: { usedPercent: 25 } } });
      expect(
        Schema.is(CodexTokenUsage)({
          threadId: "thread",
          tokenUsage: {
            total: {
              inputTokens: -1,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 0,
            },
            last: {
              inputTokens: 0,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 0,
            },
          },
        }),
      ).toBe(false);
    }),
  );

  it("installs the protocol release, accepts the fixture release, and refuses other releases", () => {
    expect(CODEX_CLI_VERSION).toBe(CODEX_PROTOCOL.version);
    expect(codex.worker.install).toEqual([
      { name: "@openai/codex", version: CODEX_CLI_VERSION, method: "global" },
    ]);
    expect(codex.worker.versions).toEqual([CODEX_CLI_VERSION, "0.164.0"]);
    expect(Option.isNone(unsupportedCodexVersion(`codex-cli ${CODEX_CLI_VERSION}`))).toBe(true);
    expect(Option.isSome(unsupportedCodexVersion("codex-cli 0.165.0"))).toBe(true);
  });
});

// Each case is a payload shape that Codex 0.172.0 adds to a type that the adapter selects.
describe("Codex 0.172.0 additions to the selected types", () => {
  it.effect("decodes a GCP account", () =>
    Effect.gen(function* () {
      const gcp = yield* Schema.decodeEffect(AccountResponse)({
        account: { type: "gcp" },
        requiresOpenaiAuth: false,
      });
      expect(gcp.account).toEqual({ type: "gcp" });
    }),
  );

  it.effect("decodes the new turn error codes", () =>
    Effect.gen(function* () {
      for (const code of ["modelNotFound", "projectSpendLimitExceeded", "inferenceHookDenied"]) {
        const completion = yield* Schema.decodeEffect(TurnCompleted)({
          turn: {
            id: "turn",
            status: "failed",
            error: { message: "Failed", codexErrorInfo: code },
          },
        });
        expect(completion.turn.error?.codexErrorInfo).toBe(code);
      }
    }),
  );

  it.effect("decodes audio in a user message", () =>
    Effect.gen(function* () {
      const user = yield* Schema.decodeEffect(UserMessageItem)({
        type: "userMessage",
        id: "user",
        content: [{ type: "audio", fileId: "file" }],
      });
      expect(user.content).toEqual([{ type: "audio", fileId: "file" }]);
    }),
  );
});

// Fails on a key that `generated` lacks, at any depth.
const decodeStrict = <T, E>(generated: Schema.Codec<T, E>, payload: E) =>
  Schema.decodeEffect(generated)(payload, { onExcessProperty: "error" });

// Each case is a payload shape that Codex 0.177.1 adds to a type that the adapter selects.
describe("Codex 0.177.1 additions to the selected types", () => {
  it.effect("decodes a ChatGPT account on a new plan type", () =>
    Effect.gen(function* () {
      const response = {
        account: { type: "chatgpt" as const, email: "dev@example.com", planType: "law" },
        requiresOpenaiAuth: true,
      };
      expect(PlanTypeValues).toContain("law");
      yield* decodeStrict(GetAccountResponse, response);
      const { account } = yield* Schema.decodeEffect(AccountResponse)(response);
      expect(account).toEqual({ type: "chatgpt", email: "dev@example.com" });
    }),
  );

  it.effect("decodes a completed turn with a client turn ID", () =>
    Effect.gen(function* () {
      const notification = {
        threadId: "thread",
        turn: { id: "turn", clientTurnId: "client-turn", items: [], status: "completed" },
      };
      yield* decodeStrict(TurnCompletedNotification, notification);
      const { turn } = yield* Schema.decodeEffect(TurnCompleted)(notification);
      expect(turn).toEqual({ id: "turn", status: "completed" });
    }),
  );

  it.effect("decodes an agent message with prompt wellbeing results", () =>
    Effect.gen(function* () {
      const item = {
        type: "agentMessage" as const,
        id: "message",
        text: "Done",
        moderation: {
          moderated: false,
          promptWellbeingResults: [{ inputItemId: "input", labels: [], scores: { calm: 0.9 } }],
        },
      };
      yield* decodeStrict(AgentMessageThreadItem, item);
      const message = yield* Schema.decodeEffect(AgentMessageItem)(item);
      expect(message).toEqual({ type: "agentMessage", id: "message", text: "Done" });
    }),
  );

  it.effect("decodes an image generation with metadata and a relative input image path", () =>
    Effect.gen(function* () {
      const item = {
        type: "imageGeneration" as const,
        id: "image",
        fileId: "file",
        status: "completed",
        imageMetadata: { width: 1024 },
        inputImages: [{ path: "images/input.png", sha256: "0".repeat(64) }],
      };
      yield* decodeStrict(ImageGenerationThreadItem, item);
      const tool = yield* Schema.decodeEffect(ToolItem)(item);
      expect(tool).toEqual({ type: "imageGeneration", id: "image", status: "completed" });
    }),
  );

  it.effect("decodes a rate-limit update with a spend control unit", () =>
    Effect.gen(function* () {
      const notification = {
        rateLimits: {
          primary: { usedPercent: 25 },
          individualLimit: {
            limit: "100",
            remainingPercent: 40,
            resetsAt: 1_765_000_000,
            unit: "usd",
            used: "60",
          },
        },
      };
      expect(SpendControlUnitValues).toContain("usd");
      yield* decodeStrict(AccountRateLimitsUpdatedNotification, notification);
      const rates = yield* Schema.decodeEffect(RateLimitsUpdated)(notification);
      expect(rates).toEqual({ rateLimits: { primary: { usedPercent: 25 } } });
    }),
  );
});
