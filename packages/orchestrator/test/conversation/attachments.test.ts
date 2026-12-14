import { assert, describe, it } from "@effect/vitest";
import { attachmentPath } from "@usine/agents/supervisor";
import { AttachmentId, AttachmentUpload } from "@usine/core/conversation";
import { storedAttachment } from "../../src/conversation/attachments.ts";

const id = AttachmentId.make("c96f9856-8992-4625-9605-b51f7649aef9");
const bytes = (text: string) => new TextEncoder().encode(text);

describe("supervisor attachment types", () => {
  for (const [format, mediaType, data, extension] of [
    ["PNG", "image/png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "png"],
    ["JPEG", "image/jpeg", new Uint8Array([255, 216, 255, 224]), "jpg"],
    ["WebP", "image/webp", bytes("RIFF1234WEBP"), "webp"],
    ["GIF87a", "image/gif", bytes("GIF87a"), "gif"],
    ["GIF89a", "image/gif", bytes("GIF89a"), "gif"],
    ["PDF", "application/pdf", bytes("%PDF-1.7"), "pdf"],
  ] as const)
    it(`stages ${format} with a .${extension} extension despite a misleading name`, () => {
      const file = storedAttachment(
        id,
        AttachmentUpload.make({ name: "upload.txt", mediaType, data }),
      );
      assert.strictEqual(file.reference.mediaType, mediaType);
      assert.strictEqual(
        attachmentPath("/work", file.reference),
        `/work/.usine-attachments/${id}.${extension}`,
      );
    });

  for (const [mediaType, header] of [
    ["image/png", "....ftypheic"],
    ["image/jpeg", "GIF89a"],
    ["image/webp", "RIFF1234WAVE"],
    ["image/webp", "xxxx1234WEBP"],
    ["image/gif", "GIF88a"],
    ["application/pdf", "%PDX-1.7"],
  ] as const)
    it(`keeps ${header} as a plain file when declared as ${mediaType}`, () => {
      const upload = AttachmentUpload.make({ name: "upload", mediaType, data: bytes(header) });
      const file = storedAttachment(id, upload);
      assert.strictEqual(file.reference.mediaType, "application/octet-stream");
      assert.deepStrictEqual(file.data, upload.data);
    });
});
