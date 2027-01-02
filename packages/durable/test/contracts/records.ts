import { ChildSessionCount } from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Option } from "effect";

import {
  Delegate,
  Delegation,
  EncodedDecision,
  EncodedEvent,
  EncodedState,
  type Intent,
  JournalRevision,
  Transition,
} from "../../src/coordinator/journal.ts";

export const envelope = (attemptId: AttemptId, sequence: number) =>
  AttemptChannel.OutboundEnvelope.make({
    version: AttemptChannel.PROTOCOL_VERSION,
    attemptId,
    sequence: AttemptChannel.Sequence.make(sequence),
    sentAt: DateTime.makeUnsafe("2026-11-11T09:00:00Z"),
    payload: AttemptChannel.WorkerUnresponsive.make({
      worker: WorkerName.make("local"),
      lastAnsweredAt: DateTime.makeUnsafe("2026-11-11T08:59:00Z"),
      reason: `probe ${sequence} timed out`,
    }),
  });

export const delegate = (number: number, assignment?: string) =>
  Delegate.make({
    delegation: Delegation.make({
      number: ChildSessionCount.make(number),
      assignment: Option.fromUndefinedOr(assignment),
    }),
  });

export const step = (
  event: string,
  options: {
    readonly decision?: string;
    readonly intents?: ReadonlyArray<Intent>;
    readonly outbound?: ReadonlyArray<AttemptChannel.OutboundEnvelope>;
  } = {},
) =>
  Transition.make({
    event: EncodedEvent.make({ _tag: event }),
    decision: EncodedDecision.make({ _tag: options.decision ?? "Delegate" }),
    state: EncodedState.make({ after: event }),
    intents: options.intents ?? [],
    outbound: options.outbound ?? [],
  });

export const revision = JournalRevision.make;
