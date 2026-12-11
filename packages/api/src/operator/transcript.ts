import { AttemptId, TranscriptSequence } from "@usine/core/attempt";
import { Schema, SchemaTransformation } from "effect";
import type { OpenApi } from "effect/http-api";
import {
  ColdTranscriptRequest,
  EarlierTranscriptRequest,
  TailTranscriptRequest,
} from "../transcript.ts";

const absent = Schema.optionalKey(Schema.Never);

/** A query value; of a repeated query key, the first, as `URLSearchParams.get` reads it. */
export const queryValue = Schema.Union([
  Schema.String,
  Schema.NonEmptyArray(Schema.String).pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (values) => values[0],
        encode: (value) => [value],
      }),
    ),
  ),
]);
const sequence = queryValue.pipe(
  Schema.decodeTo(Schema.FiniteFromString),
  Schema.decodeTo(TranscriptSequence),
);

/**
 * The transcript cursors of a run read, decoded into the transcript request that they name. Each
 * wire variant rules out the other cursors before decoding into the domain request. Unknown search
 * keys are ignored.
 */
export const transcriptQuery = Schema.Union([
  Schema.Struct({ after: absent, before: absent, attempt: absent }).pipe(
    Schema.decodeTo(
      Schema.toType(ColdTranscriptRequest),
      SchemaTransformation.transform({
        decode: () => ColdTranscriptRequest.make(),
        encode: () => ({}),
      }),
    ),
  ),
  Schema.Struct({ after: sequence, before: absent, attempt: absent }).pipe(
    Schema.decodeTo(
      Schema.toType(TailTranscriptRequest),
      SchemaTransformation.transform({
        decode: ({ after }) => TailTranscriptRequest.make({ after }),
        encode: ({ after }) => ({ after }),
      }),
    ),
  ),
  Schema.Struct({
    after: absent,
    before: sequence,
    attempt: queryValue.pipe(Schema.decodeTo(AttemptId)),
  }).pipe(
    Schema.decodeTo(
      Schema.toType(EarlierTranscriptRequest),
      SchemaTransformation.transform({
        decode: ({ before, attempt }) =>
          EarlierTranscriptRequest.make({ before, attemptId: attempt }),
        encode: ({ before, attemptId }) => ({ before, attempt: attemptId }),
      }),
    ),
  ),
]);

/**
 * An OpenAPI transform that lists the cursors of {@link transcriptQuery}, each with its
 * description. Effect omits the parameters of a union query schema.
 */
export const transcriptCursors: OpenApi.Transform["Service"] = (operation) => ({
  ...operation,
  parameters: [
    ...operation.parameters,
    ...[
      {
        name: "after",
        schema: TranscriptSequence,
        description:
          "Return messages after this sequence. Cannot be combined with before or attempt.",
      },
      {
        name: "before",
        schema: TranscriptSequence,
        description:
          "Return messages before this sequence. Requires attempt; cannot be combined with after.",
      },
      {
        name: "attempt",
        schema: AttemptId,
        description:
          "The attempt to read earlier messages from. Requires before; cannot be combined with after.",
      },
    ].map(({ name, schema, description }) => ({
      name,
      in: "query",
      required: false,
      description,
      schema: Schema.toJsonSchemaDocument(schema).schema,
    })),
  ],
});
