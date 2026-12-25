import { LINK_PATH, sourcePath } from "@usine/api/computer/link";
import type { ServerOrigin } from "../deployment.ts";
import type { ComputerId } from "@usine/core/computer";
import {
  Attachment,
  type ConversationId,
  MAX_ATTACHMENT_BYTES,
  StoredAttachment,
} from "@usine/core/conversation";
import type { ReadSourceArchive } from "@usine/executor/supervisor";
import { Effect, Option, type Redacted, Schema, Stream } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { InstanceRequestError } from "./errors.ts";

/** The body of a refusal by usine, which an answer of a proxy in between doesn't have. */
const Refusal = Schema.Struct({ code: Schema.NonEmptyString, message: Schema.NonEmptyString });

const decodeRefusal = Schema.decodeEffect(Schema.fromJsonString(Refusal));
const decodeAttachment = Schema.decodeEffect(
  StoredAttachment.pipe(Schema.toCodecJson, Schema.fromJsonString),
);

const sameAttachment = Schema.toEquivalence(Attachment);

/** The size of the largest JSON answer: an attachment in Base64 with its description. */
const ANSWER_BYTES = 2 * MAX_ATTACHMENT_BYTES;

/** Reads the text of `response`, and fails once it is larger than any answer of an instance. */
const textOf = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    let bytes = 0;
    return response.stream.pipe(
      Stream.mapEffect((chunk) => {
        bytes += chunk.byteLength;
        return bytes > ANSWER_BYTES
          ? Effect.fail(
              InstanceRequestError.make({
                message: `The instance's answer is larger than ${ANSWER_BYTES} bytes`,
              }),
            )
          : Effect.succeed(chunk);
      }),
      Stream.decodeText(),
      Stream.mkString,
    );
  });

/** What a computer reads from its instance over HTTPS, beside its link. */
export const instanceAt = Effect.fn("Computer.instance")(function* (
  origin: ServerOrigin,
  token: Redacted.Redacted<string>,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)),
    HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    // Another origin than the instance's never gets the token or answers for the instance.
    HttpClient.transform((response) =>
      Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );
  const found = HttpClient.filterStatusOk(client);
  const failed = (error: { readonly message: string }) =>
    InstanceRequestError.make({ message: error.message });

  /** Reads the attachment `reference` of a conversation, and refuses any other file. */
  const attachment = Effect.fn("Computer.attachment")(function* (
    conversation: ConversationId,
    reference: Attachment,
  ) {
    const { id, size } = reference;
    yield* Effect.annotateCurrentSpan({ conversation, attachment: id });
    const stored = yield* found
      .get(`/api/conversations/${conversation}/attachments/${id}`)
      .pipe(Effect.flatMap(textOf), Effect.flatMap(decodeAttachment), Effect.mapError(failed));
    if (sameAttachment(stored.reference, reference) && stored.data.byteLength === size)
      return stored;
    yield* Effect.logWarning("The instance answered with another attachment", {
      conversation,
      attachment: id,
      answered: stored.reference.id,
      size,
      bytes: stored.data.byteLength,
    });
    return yield* InstanceRequestError.make({
      message: `The instance answered with another file than attachment ${id}`,
    });
  });

  const sources =
    (computer: ComputerId): ReadSourceArchive =>
    (repository, revision) =>
      found.get(sourcePath(computer, repository, revision)).pipe(
        Effect.map(({ stream }) => stream),
        Stream.unwrap,
        Stream.mapError(failed),
      );

  /**
   * Why usine refuses to open a link with this token, or `None` when it would open one or doesn't
   * answer. A refused WebSocket doesn't say why.
   */
  const refusal = client.get(LINK_PATH).pipe(
    Effect.flatMap((response) => {
      if (response.status === 401 || response.status === 403)
        return textOf(response).pipe(Effect.flatMap(decodeRefusal), Effect.asSome);
      return response.status >= 300 && response.status < 400
        ? Effect.logWarning("The instance's address redirects; use the address that it leads to", {
            origin,
            status: response.status,
          }).pipe(Effect.as(Option.none()))
        : Effect.succeedNone;
    }),
    Effect.map(Option.map(({ message }) => message)),
    Effect.catch((error) =>
      Effect.logInfo("The instance didn't say why the link closed", { reason: error.message }).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
    Effect.withSpan("Computer.refusal"),
  );

  return { attachment, sources, refusal };
});

export type Instance = Effect.Success<ReturnType<typeof instanceAt>>;
