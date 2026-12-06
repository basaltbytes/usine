import { Effect, Schema } from "effect";
import { EnginePersistenceError } from "../engine/error.ts";

const ContentJson = Schema.fromJsonString(Schema.Json);

/** Encodes output content as the JSON text whose UTF-8 bytes its size and SHA-256 describe. */
export const encodeContent = (content: Schema.Json) =>
  Schema.encodeEffect(ContentJson)(content).pipe(Effect.orDie);

/** Decodes the JSON text of output content. */
export const decodeContent = Schema.decodeUnknownEffect(ContentJson);

/** Returns the gzip encoding of the UTF-8 bytes of `text`. */
export const compress = (text: string) =>
  Effect.promise(() =>
    new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")))
      .arrayBuffer()
      .then((body) => new Uint8Array(body)),
  );

/** Returns the UTF-8 text of gzip `body`; fails for a corrupt body. */
export const decompress = (body: Uint8Array) =>
  Effect.tryPromise({
    try: () =>
      new Response(
        new Blob([new Uint8Array(body)]).stream().pipeThrough(new DecompressionStream("gzip")),
      ).text(),
    catch: (cause) => EnginePersistenceError.make({ operation: "decompress step output", cause }),
  });
