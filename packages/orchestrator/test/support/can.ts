import { assert } from "@effect/vitest";
import { catalog } from "@usine/api/messages";
import { type Can, allowed, refused } from "@usine/core/can";
import { Message, MessageCode, type MessageEntry, renderMessageResult } from "@usine/core/message";
import { ConversationId } from "@usine/core/conversation";
import { CallTarget, PermissionRequestId } from "@usine/core/permission-request";
import { PermissionRequestFact } from "../../src/operator/needs/fact.ts";
import { DateTime, Result, Schema } from "effect";
import type { KnownRunStateView, RunCan, RunStateTag } from "@usine/api/run";
import type { KnownNeedView, NeedView } from "@usine/api/needs";

/** A waiting request that can only be cleared by answering it. */
export const permissionRequestFact = PermissionRequestFact.make({
  id: "permission:r1",
  conversation: ConversationId.make("c1"),
  request: PermissionRequestId.make("r1"),
  summary: "Approve a run",
  target: CallTarget.make("run run-1"),
  since: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
});

const notAllowed = refused(
  Message.make({
    code: MessageCode.make("run.not_allowed"),
    data: {},
    message: "The run's state doesn't allow this.",
  }),
);

/** Returns the run state `tag` as views show it, with a label that names the tag. */
export const stateView = (tag: RunStateTag): KnownRunStateView => ({
  _tag: tag,
  label: Message.make({
    code: MessageCode.make(`run.state.${tag.replaceAll(/\B([A-Z])/gu, "_$1").toLowerCase()}`),
    data: {},
    message: tag,
  }),
});

/** Returns a run's `can` that allows the operations in `allows` and refuses every other one. */
export const runCan = (allows: ReadonlyArray<keyof RunCan>): RunCan => {
  const entry = (operation: keyof RunCan): Can =>
    allows.includes(operation) ? allowed : notAllowed;
  return {
    approve: entry("approve"),
    retry: entry("retry"),
    retryWithCurrentAgent: entry("retryWithCurrentAgent"),
    editAndRetry: entry("editAndRetry"),
    resolveFailure: entry("resolveFailure"),
    applyCiLabels: entry("applyCiLabels"),
    pickOutcome: entry("pickOutcome"),
    cancel: entry("cancel"),
    runAgain: entry("runAgain"),
    intervene: entry("intervene"),
  };
};

/** Returns `need`, which the server built, as a need of a kind of its contract. */
export const known = (need: NeedView): KnownNeedView => {
  assert(need._tag !== "Unknown", `the server built a need of an unknown kind: ${need.id}`);
  return need;
};

/** Returns a need's fields without `can`, which its dismissal changes. */
export const withoutCan = ({ can: _can, ...need }: NeedView) => need;

/** Returns needs without `can`, ordered by ID, to compare them as sets. */
export const byId = (needs: ReadonlyArray<NeedView>) =>
  needs.map(withoutCan).sort((a, b) => a.id.localeCompare(b.id));

/**
 * Asserts that the reason of a refused `entry` comes from the core's catalog: its code has an
 * entry, its data is exactly what the entry's schema encodes, and its message is the sentence that
 * the entry renders from that data. Returns the reason's code, or `allowed`.
 */
export const assertCatalogReason = (entry: Can): string => {
  if (entry.allowed) return "allowed";
  const { code, data, message } = entry.reason;
  assert.isTrue(Object.hasOwn(catalog, code), `${code} is in the core's catalog`);
  // SAFETY: the assertion above checks that the code is in the catalog, and the test checks the
  // reason's data against the entry's schema, whatever its type.
  const messages = catalog[code as keyof typeof catalog] as MessageEntry;
  const decoded = Schema.decodeResult(messages.data)(data);
  assert.isTrue(Result.isSuccess(decoded), `${code}: the data decodes`);
  if (Result.isSuccess(decoded)) {
    assert.deepStrictEqual(
      Result.getOrUndefined(Schema.encodeResult(messages.data)(decoded.success)),
      data,
      `${code}: the data holds the keys of the entry's schema and no other`,
    );
  }
  const rendered = renderMessageResult(messages, data);
  assert.isTrue(Result.isSuccess(rendered), `${code}: the data renders`);
  if (Result.isSuccess(rendered)) assert.strictEqual(message, rendered.success.message, code);
  return code;
};
