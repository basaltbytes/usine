import { LINK_PATH, sourcePath } from "@usine/api/computer/link";
import type { ServerOrigin } from "../deployment.ts";
import type { ComputerId } from "@usine/core/computer";
import { type Attachment, type ConversationId, StoredAttachment } from "@usine/core/conversation";
import type { ReadSourceArchive } from "@usine/executor/supervisor";
import { type Brand, Effect, Option, type Redacted, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** A request to the instance that didn't return what the computer asked for. */
export class InstanceRequestError extends Schema.TaggedError<
  InstanceRequestError,
  Brand.Brand<"@usine/server/computer/instance/InstanceRequestError">
>("@usine/server/InstanceRequestError")("InstanceRequestError", {
  message: Schema.NonEmptyString,
}) {}

/** The body of a refusal by usine, which an answer of a proxy in between doesn't have. */
const Refusal = Schema.Struct({ code: Schema.NonEmptyString, message: Schema.NonEmptyString });

/** What a computer reads from its instance over HTTPS, beside its link. */
export const makeInstance = Effect.fn("Computer.instance")(function* (
  origin: ServerOrigin,
  token: Redacted.Redacted<string>,
) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)),
    HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
  );
  const found = HttpClient.filterStatusOk(client);
  const failed = (error: { readonly message: string }) =>
    InstanceRequestError.make({ message: error.message });

  /** Reads an attachment of a conversation. */
  const attachment = Effect.fn("Computer.attachment")(function* (
    conversation: ConversationId,
    { id }: Attachment,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation, attachment: id });
    return yield* found
      .get(`/api/conversations/${conversation}/attachments/${id}`)
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(StoredAttachment)),
        Effect.mapError(failed),
      );
  });

  const sources =
    (computer: ComputerId): ReadSourceArchive =>
    (repository, revision) =>
      found
        .get(sourcePath(computer, repository, revision))
        .pipe(HttpClientResponse.stream, Stream.mapError(failed));

  /**
   * Why usine refuses to open a link with this token, or `None` when it would open one or doesn't
   * answer. A refused WebSocket doesn't say why.
   */
  const refusal = client.get(LINK_PATH).pipe(
    Effect.flatMap((response) =>
      response.status === 401 || response.status === 403
        ? response.pipe(HttpClientResponse.schemaBodyJson(Refusal), Effect.asSome)
        : Effect.succeedNone,
    ),
    Effect.map(Option.map(({ message }) => message)),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.withSpan("Computer.refusal"),
  );

  return { attachment, sources, refusal };
});

export type Instance = Effect.Success<ReturnType<typeof makeInstance>>;
