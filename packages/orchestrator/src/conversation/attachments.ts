import type {
  AttachmentId,
  AttachmentUpload,
  ConversationId,
  StoredAttachment,
} from "@usine/core/conversation";
import { Clock, Duration, Effect, Schedule } from "effect";
import { InvalidAttachment } from "./model.ts";
import type { ConversationStoreError } from "./store.ts";

const matchesSignature = ({ mediaType, data }: AttachmentUpload) => {
  const header = String.fromCharCode(...data.subarray(0, 12));
  switch (mediaType) {
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff");
    case "image/gif":
      return header.startsWith("GIF87a") || header.startsWith("GIF89a");
    case "image/webp":
      return header.startsWith("RIFF") && header.slice(8) === "WEBP";
    case "application/pdf":
      return header.startsWith("%PDF-");
    default:
      return true;
  }
};

export const storedAttachment = (id: AttachmentId, upload: AttachmentUpload): StoredAttachment => ({
  reference: {
    id,
    name: upload.name,
    mediaType: matchesSignature(upload) ? upload.mediaType : "application/octet-stream",
    size: upload.data.byteLength,
  },
  data: upload.data,
});

const MAX_FILES = 64;
const MAX_MIB = 12;

/** Pending uploads reserve one use. Each subsequent post adds another copy to model history. */
export const checkAttachmentBudget = Effect.fn("ConversationStore.checkAttachmentBudget")(
  function* (
    conversation: ConversationId,
    files: ReadonlyArray<{ readonly size: number; readonly uses: number }>,
  ) {
    let count = 0;
    let bytes = 0;
    for (const file of files) {
      const copies = Math.max(1, file.uses);
      count += copies;
      bytes += copies * file.size;
    }
    yield* Effect.annotateCurrentSpan({ conversation, count, bytes });
    if (count <= MAX_FILES && bytes <= MAX_MIB * 1024 ** 2) return;
    yield* Effect.logInfo("Conversation attachment limit exceeded", { conversation, count, bytes });
    return yield* InvalidAttachment.make({
      message: `Each conversation can have up to ${MAX_FILES} attachments totaling ${MAX_MIB} MiB. Start a new conversation or wait for unused uploads to expire.`,
    });
  },
);

export const missingUpload = (conversation: ConversationId, attachment: AttachmentId) =>
  Effect.logInfo("Upload expired before posting", { conversation, attachment }).pipe(
    Effect.andThen(
      Effect.fail(
        InvalidAttachment.make({ message: "The upload is missing. Attach the file again." }),
      ),
    ),
  );

export const pruneUnusedUploads = (
  remove: (cutoff: number) => Effect.Effect<number, ConversationStoreError>,
) =>
  Effect.gen(function* () {
    const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis("15 minutes");
    const count = yield* remove(cutoff);
    if (count > 0) yield* Effect.logInfo("Removed unused conversation uploads", { count });
  }).pipe(
    Effect.withSpan("ConversationStore.pruneUnusedUploads"),
    Effect.catchTag("ConversationStoreError", ({ operation, cause }) =>
      Effect.logWarning("Could not remove unused conversation uploads, retrying in one minute", {
        operation,
        cause,
      }),
    ),
    Effect.repeat(Schedule.spaced("1 minute")),
    Effect.forkScoped,
  );
