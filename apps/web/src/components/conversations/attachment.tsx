import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type Attachment, type ConversationId, isAttachmentImage } from "@usine/core/conversation";
import { Base64 } from "effect/encoding";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { rejectionMessage } from "~/lib/api";
import { attachmentQuery } from "~/lib/conversations/queries";
import { downloadAttachmentLabel } from "~/lib/conversations/strings";

type MessageAttachmentProps = {
  readonly conversation: ConversationId;
  readonly file: Attachment;
};

export const MessageAttachment = ({ conversation, file }: MessageAttachmentProps) => {
  const image = isAttachmentImage(file.mediaType);
  const query = useQuery({ ...attachmentQuery(conversation, file.id), enabled: image });
  const download = async () => {
    const stored = query.data ?? (await query.refetch()).data;
    if (stored === undefined) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([new Uint8Array(stored.data)], { type: "application/octet-stream" }),
    );
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  };
  return (
    <div className="max-w-full space-y-1">
      {image && query.data !== undefined && (
        <img
          className="h-24 max-w-full rounded-md object-contain"
          src={`data:${file.mediaType};base64,${Base64.encode(query.data.data)}`}
          alt={file.name}
        />
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-w-full"
        disabled={query.isFetching}
        aria-label={downloadAttachmentLabel(file.name)}
        onClick={download}
      >
        <DownloadSimpleIcon />
        <span className="truncate">{file.name}</span>
      </Button>
      {query.isError && <ErrorAlert message={rejectionMessage(query.error)} />}
    </div>
  );
};
