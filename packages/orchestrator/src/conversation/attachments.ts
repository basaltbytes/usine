import type { AttachmentId, AttachmentUpload, StoredAttachment } from "@usine/core/conversation";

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
