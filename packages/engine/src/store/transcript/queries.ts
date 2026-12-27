import { declaredPool, type PoolDescriptor } from "@usine/core/agent/pool";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";

import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";

import { DateTime, Effect, Match, Option, Schema } from "effect";
import { jsonExtract, jsonSet, jsonValue } from "../../database/dialect.ts";
import type { RunDatabaseClient } from "../../database/database.ts";
import {
  attemptTranscripts,
  poolRateLimits,
  sessionUsage,
  transcriptSeals,
} from "../../database/schema.ts";

import { backgroundEvents, poolRateLimitsTag, workerNotices } from "./attention.ts";
import { sealedTranscript } from "./segments.ts";
import type { TranscriptCodec } from "./codec.ts";

import { TranscriptQuery } from "../../transcript.ts";

import {
  decodeTranscriptRows,
  encodeDateTime,
  encodeEnvelope,
  transcriptEntryFromRow,
} from "../codec.ts";

const SealWatermarks = Schema.Struct({
  lastInboundSequence: Schema.NullOr(AttemptChannel.Sequence),
  lastOutboundSequence: Schema.NullOr(AttemptChannel.Sequence),
});

/** Returns the transcript queries that run on the caller's transaction. */
export const transcriptQueries = (
  database: RunDatabaseClient,
  codec: TranscriptCodec["Service"],
) => {
  /**
   * Reports whether the envelope was new and whether it advanced session usage. Redelivery
   * with the same direction and sequence keeps the first copy. For pools that report their
   * windows separately, each omitted window keeps its last reading.
   */
  const appendTranscript = Effect.fn("RunStoreQueries.appendTranscript")(function* (
    direction: AttemptChannel.Direction,
    envelope: AttemptChannel.Envelope,
    receivedAt: DateTime.Utc,
    pools: ReadonlyArray<PoolDescriptor>,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId: envelope.attemptId, direction });
    const storedSeals = yield* database
      .select({
        lastInboundSequence: transcriptSeals.lastInboundSequence,
        lastOutboundSequence: transcriptSeals.lastOutboundSequence,
      })
      .from(transcriptSeals)
      .where(eq(transcriptSeals.attemptId, envelope.attemptId))
      .execute();
    const seals = yield* Schema.decodeEffect(Schema.Array(SealWatermarks))(storedSeals);
    const seal = seals[0];
    const highWater =
      direction === "inbound" ? seal?.lastInboundSequence : seal?.lastOutboundSequence;
    if (highWater != null && envelope.sequence <= highWater) {
      yield* Effect.logDebug("Sealed transcript envelope already stored", {
        attemptId: envelope.attemptId,
        direction,
        channelSequence: envelope.sequence,
        highWater,
      });
      return "duplicate" as const;
    }
    const values = {
      attemptId: envelope.attemptId,
      envelope: yield* encodeEnvelope(envelope),
      receivedAt: encodeDateTime(receivedAt),
    };
    const inserted = yield* database
      .insert(attemptTranscripts)
      .values({ ...values, direction, channelSequence: envelope.sequence })
      .onConflictDoNothing()
      .returning({ sequence: attemptTranscripts.sequence })
      .execute();
    const row = inserted[0];
    if (row === undefined) return "duplicate" as const;
    if (direction !== "outbound" || envelope.payload._tag !== "SessionEvent")
      return "appended" as const;

    const event = envelope.payload.event;
    if (event._tag === "SessionTokensUpdated") {
      yield* Effect.annotateCurrentSpan({ sessionId: event.session.id });
      const usage = { ...values, sequence: row.sequence, totalTokens: event.totalTokens };
      const updated = yield* database
        .insert(sessionUsage)
        .values({ ...usage, sessionId: event.session.id })
        .onConflictDoUpdate({
          target: [sessionUsage.attemptId, sessionUsage.sessionId],
          set: usage,
          setWhere: gt(sql`excluded.total_tokens`, sessionUsage.totalTokens),
        })
        .returning({ sequence: sessionUsage.sequence })
        .execute();
      yield* Effect.logDebug(
        updated.length > 0
          ? "Session usage projection advanced"
          : "Token report did not exceed stored session usage",
        {
          attemptId: envelope.attemptId,
          sessionId: event.session.id,
          sequence: row.sequence,
          totalTokens: event.totalTokens,
          updated: updated.length > 0,
        },
      );
      if (updated.length > 0) return "usageAdvanced" as const;
    } else if (event._tag === poolRateLimitsTag) {
      yield* Effect.annotateCurrentSpan({ pool: event.pool });
      const limits = { ...values, sequence: row.sequence };
      const updated = yield* database
        .insert(poolRateLimits)
        .values({ ...limits, pool: event.pool })
        .onConflictDoUpdate({
          target: poolRateLimits.pool,
          set: {
            ...limits,
            envelope:
              declaredPool(pools, event.pool).windows === "separately"
                ? jsonSet(
                    sql`excluded.envelope`,
                    ["primary", "secondary"].map((window) => {
                      const path = `$.payload.event.rateLimits.${window}`;
                      return [
                        path,
                        jsonValue(
                          sql`coalesce(${jsonExtract(sql`excluded.envelope`, path)}, ${jsonExtract(poolRateLimits.envelope, path)})`,
                        ),
                      ];
                    }),
                  )
                : limits.envelope,
          },
          setWhere: gt(sql`excluded.sequence`, poolRateLimits.sequence),
        })
        .returning({ sequence: poolRateLimits.sequence })
        .execute();
      yield* Effect.logDebug(
        updated.length > 0
          ? "Pool rate-limit projection advanced"
          : "Pool report did not advance transcript sequence",
        {
          attemptId: envelope.attemptId,
          pool: event.pool,
          sequence: row.sequence,
          updated: updated.length > 0,
        },
      );
    }
    return "appended" as const;
  });

  /** Returns whether the agent of the open Attempt started. Only closed Attempts have sealed rows. */
  const agentStarted = Effect.fn("RunStoreQueries.agentStarted")(function* (attemptId: AttemptId) {
    yield* Effect.annotateCurrentSpan({ attemptId });
    const rows = yield* database
      .select({ sequence: attemptTranscripts.sequence })
      .from(attemptTranscripts)
      .where(
        and(
          eq(attemptTranscripts.attemptId, attemptId),
          eq(
            attemptTranscripts.payloadTag,
            "Started" satisfies AttemptChannel.OutboundPayload["_tag"],
          ),
        ),
      )
      .limit(1)
      .execute();
    return rows.length > 0;
  });

  const transcript = Effect.fn("RunStoreQueries.transcript")(function* (query: TranscriptQuery) {
    yield* Effect.annotateCurrentSpan({ attemptId: query.attemptId, query: query._tag });
    if (query._tag !== "TranscriptUsageQuery") {
      const seals = yield* database
        .select({ attemptId: transcriptSeals.attemptId })
        .from(transcriptSeals)
        .where(eq(transcriptSeals.attemptId, query.attemptId))
        .execute();
      if (seals.length > 0) return yield* sealedTranscript(database, codec, query);
    }
    const selection = database
      .select({
        sequence: attemptTranscripts.sequence,
        attemptId: attemptTranscripts.attemptId,
        direction: attemptTranscripts.direction,
        envelope: attemptTranscripts.envelope,
        receivedAt: attemptTranscripts.receivedAt,
      })
      .from(attemptTranscripts);
    const attempt = eq(attemptTranscripts.attemptId, query.attemptId);
    const rows = yield* Match.valueTags(query, {
      TranscriptUsageQuery: () =>
        database
          .select({
            sequence: sessionUsage.sequence,
            attemptId: sessionUsage.attemptId,
            direction: sql<AttemptChannel.Direction>`'outbound'`,
            envelope: sessionUsage.envelope,
            receivedAt: sessionUsage.receivedAt,
          })
          .from(sessionUsage)
          .where(eq(sessionUsage.attemptId, query.attemptId))
          .orderBy(asc(sessionUsage.sequence))
          .execute(),
      TranscriptWorkerQuery: () =>
        selection
          .where(
            eq(
              attemptTranscripts.sequence,
              database
                .select({
                  sequence: sql<number>`max(${attemptTranscripts.sequence})`
                    .mapWith(Number)
                    .as("sequence"),
                })
                .from(attemptTranscripts)
                .where(
                  and(
                    attempt,
                    eq(attemptTranscripts.direction, "outbound"),
                    inArray(attemptTranscripts.payloadTag, [...workerNotices]),
                    isNull(attemptTranscripts.eventTag),
                  ),
                ),
            ),
          )
          .execute(),
      TranscriptBackgroundQuery: () => {
        const latest = database
          .select({ sequence: sql<number>`max(${attemptTranscripts.sequence})`.as("sequence") })
          .from(attemptTranscripts)
          .where(
            and(
              attempt,
              eq(attemptTranscripts.payloadTag, "SessionEvent"),
              inArray(attemptTranscripts.eventTag, [...backgroundEvents]),
            ),
          )
          .groupBy(
            attemptTranscripts.sessionId,
            sql`${attemptTranscripts.eventTag} = 'BackgroundWorkUpdated'`,
          );
        return selection
          .where(inArray(attemptTranscripts.sequence, latest))
          .orderBy(asc(attemptTranscripts.sequence))
          .execute();
      },
      TranscriptSessionsQuery: () => {
        const latestSessions = database
          .select({
            sequence: sql<number>`max(${attemptTranscripts.sequence})`
              .mapWith(Number)
              .as("sequence"),
          })
          .from(attemptTranscripts)
          .where(
            and(
              attempt,
              eq(attemptTranscripts.payloadTag, "SessionEvent"),
              inArray(attemptTranscripts.eventTag, [
                "SessionStarted",
                "SessionIdle",
                "SessionResumed",
                "SessionFinished",
              ]),
            ),
          )
          .groupBy(
            attemptTranscripts.sessionId,
            // Keeps launch metadata next to the latest lifecycle state, even after completion.
            sql`${attemptTranscripts.eventTag} = 'SessionStarted'`,
          );
        const latestInterventions = database
          .select({
            sequence: sql<number>`max(${attemptTranscripts.sequence})`
              .mapWith(Number)
              .as("sequence"),
          })
          .from(attemptTranscripts)
          .where(
            and(
              attempt,
              inArray(attemptTranscripts.payloadTag, [
                "InterventionApplied",
                "InterventionRejected",
              ]),
            ),
          )
          .groupBy(
            sql`coalesce(${attemptTranscripts.sessionId}, '@parent')`,
            jsonExtract(attemptTranscripts.envelope, "$.payload.inputSequence"),
          );
        return selection
          .where(inArray(attemptTranscripts.sequence, latestSessions.unionAll(latestInterventions)))
          .orderBy(asc(attemptTranscripts.sequence))
          .execute();
      },
      TranscriptAllQuery: () =>
        selection.where(attempt).orderBy(asc(attemptTranscripts.sequence)).execute(),
      TranscriptTailQuery: ({ after, limit }) =>
        selection
          .where(and(attempt, gt(attemptTranscripts.sequence, after)))
          .orderBy(asc(attemptTranscripts.sequence))
          .limit(limit)
          .execute(),
      TranscriptPageQuery: ({ before, limit }) =>
        selection
          .where(
            and(
              attempt,
              Option.match(before, {
                onNone: () => undefined,
                onSome: (sequence) => lt(attemptTranscripts.sequence, sequence),
              }),
            ),
          )
          .orderBy(desc(attemptTranscripts.sequence))
          .limit(limit)
          .execute(),
    });
    // An unknown key in a transcript row is corruption.

    return (yield* decodeTranscriptRows(rows, { onExcessProperty: "error" }))
      .map(transcriptEntryFromRow)
      .sort((left, right) => left.sequence - right.sequence);
  });

  return { agentStarted, appendTranscript, transcript };
};
