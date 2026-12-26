import { ArrowUpIcon, StopIcon, PaperclipIcon, XIcon } from "@phosphor-icons/react";
import type { ContextUsage } from "@usine/core/agent/session";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "@usine/core/conversation";
import type { Draft } from "~/lib/conversations/attachments";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { type ReactNode, type Ref, useId, useRef, useState } from "react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "~/components/ui/input-group";
import { TextTooltip } from "~/components/text-tooltip";
import { Progress, ProgressLabel, ProgressValue } from "~/components/ui/progress";
import { Spinner } from "~/components/ui/spinner";
import { sendOnEnter } from "~/lib/composer";
import { composerHint, composerPlaceholder } from "~/lib/strings";
import {
  attachLabel,
  attachmentLimit,
  removeAttachmentLabel,
  contextLabel,
  contextDetail,
  followUpPlaceholder,
  messageLabel,
  messagePlaceholder,
  sendingLabel,
  sendLabel,
  stoppingLabel,
  stopLabel,
} from "~/lib/conversations/strings";

type PromptInputProps = {
  readonly value: string;
  readonly context?: ContextUsage | undefined;
  readonly change: (value: string) => void;
  /** The attached files, which the owner of the draft keeps while it shows no message box. */
  readonly files: ReadonlyArray<File>;
  readonly changeFiles: (files: ReadonlyArray<File>) => void;
  readonly send: (draft: Draft) => void;
  readonly sending: boolean;
  /** Whether the message can't be sent yet, for example without a place to run. */
  readonly blocked?: boolean;
  /** Cancels the running turn, or `undefined` when no turn runs or the member may not cancel. */
  readonly stop?: (() => void) | undefined;
  readonly stopping?: boolean;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  /** The text of the empty box; by default it asks for a question or a follow-up. */
  readonly placeholder?: string;
  /** The controls beside the send button, such as where the message runs. */
  readonly controls?: ReactNode;
};

/**
 * The AI Elements prompt input on the Input Group: a message box that sends with Enter and takes
 * a new line with Shift+Enter, with file uploads by paste, drop, or file picker. While a turn runs and the box is
 * empty, the button stops the turn; with text, it sends a message that queues after the turn.
 */
export const PromptInput = ({
  value,
  context,
  change,
  files,
  changeFiles,
  send,
  sending,
  blocked = false,
  stop,
  stopping = false,
  inputRef,
  placeholder,
  controls,
}: PromptInputProps) => {
  const hint = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [tooLarge, setTooLarge] = useState(false);
  const empty = value.trim().length === 0 && files.length === 0;
  const add = (incoming: FileList) => {
    if (sending || incoming.length === 0) return;
    const next = [...files, ...incoming];
    const over =
      next.length > MAX_ATTACHMENTS ||
      next.reduce((size, file) => size + file.size, 0) > MAX_ATTACHMENT_BYTES;
    setTooLarge(over);
    if (!over) changeFiles(next);
  };
  return (
    <form
      onPaste={(event) => {
        if (event.clipboardData.files.length === 0) return;
        event.preventDefault();
        add(event.clipboardData.files);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        add(event.dataTransfer.files);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (empty || sending || blocked) return;
        setTooLarge(false);
        send({ text: value, files });
        event.currentTarget.querySelector("textarea")?.focus();
      }}
    >
      <input
        hidden
        ref={picker}
        type="file"
        multiple
        aria-label={attachLabel}
        disabled={sending}
        onChange={(event) => {
          if (event.target.files !== null) add(event.target.files);
          event.target.value = "";
        }}
      />
      {tooLarge && <ErrorAlert message={attachmentLimit} />}
      {files.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1">
          {files.map((file, index) => (
            <Button
              key={`${index}-${file.name}`}
              type="button"
              size="sm"
              variant="outline"
              className="max-w-full"
              disabled={sending}
              aria-label={removeAttachmentLabel(file.name)}
              onClick={() => {
                changeFiles(files.filter((_, position) => position !== index));
                setTooLarge(false);
              }}
            >
              <span className="truncate">{file.name}</span>
              <XIcon />
            </Button>
          ))}
        </div>
      )}
      <InputGroup variant="composer">
        <InputGroupTextarea
          variant="composer"
          ref={inputRef}
          value={value}
          rows={2}
          aria-label={messageLabel}
          aria-describedby={hint}
          placeholder={composerPlaceholder(
            placeholder ?? (stop === undefined ? messagePlaceholder : followUpPlaceholder),
          )}
          className="max-h-60 min-h-14"
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => sendOnEnter(event, () => event.currentTarget.form?.requestSubmit())}
        />
        <InputGroupAddon variant="composer" align="block-end" className="cursor-default">
          <InputGroupButton
            type="button"
            size="icon-sm"
            aria-label={attachLabel}
            disabled={sending}
            className="pointer-coarse:size-11 max-sm:size-11"
            onClick={() => picker.current?.click()}
          >
            <PaperclipIcon />
          </InputGroupButton>
          {context !== undefined && (
            <TextTooltip text={contextDetail(context)} repeats>
              <Progress
                value={context.used}
                max={context.window}
                aria-valuetext={contextDetail(context)}
                className="w-28 shrink-0"
              >
                <ProgressLabel>{contextLabel}</ProgressLabel>
                <ProgressValue />
              </Progress>
            </TextTooltip>
          )}
          <InputGroupText
            weight="normal"
            id={hint}
            className={empty ? "sr-only" : "max-sm:sr-only"}
          >
            {composerHint}
          </InputGroupText>
          <div className="ml-auto min-w-0">{controls}</div>
          {stop !== undefined && empty && !sending ? (
            <InputGroupButton
              appearance="round"
              type="button"
              variant="default"
              size="icon-sm"
              aria-label={stopping ? stoppingLabel : stopLabel}
              disabled={stopping}
              className="shrink-0 self-end pointer-coarse:size-11 max-sm:size-11"
              onClick={(event) => {
                // The second click of a double-click on Send lands here once the draft clears.
                if (event.detail > 1) return;
                stop();
                // A key press (detail 0) disables the focused button, so focus goes to the box.
                if (event.detail === 0)
                  event.currentTarget.form?.querySelector("textarea")?.focus();
              }}
            >
              {stopping ? <Spinner /> : <StopIcon weight="fill" />}
            </InputGroupButton>
          ) : (
            <InputGroupButton
              appearance="round"
              type="submit"
              variant="default"
              size="icon-sm"
              aria-label={sending ? sendingLabel : sendLabel}
              disabled={empty || sending || blocked}
              className="shrink-0 self-end pointer-coarse:size-11 max-sm:size-11"
            >
              {sending ? <Spinner /> : <ArrowUpIcon weight="bold" />}
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
};
