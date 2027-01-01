import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import type { ContextUsage } from "@usine/core/agent/session";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "@usine/core/conversation";
import { Option } from "effect";
import type { Draft } from "~/lib/conversations/attachments";
import { type BoxAction, PromptAction } from "~/components/conversations/prompt-action";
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
import { ProgressRing } from "~/components/ui/progress";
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
} from "~/lib/conversations/strings";

type PromptInputProps = {
  readonly value: string;
  /**
   * The use of the context window. `None` keeps the ring's place until the conversation reports it,
   * so that nothing moves then. Without the property, the box has no such place.
   */
  readonly context?: Option.Option<ContextUsage>;
  readonly change: (value: string) => void;
  /** The attached files, which the owner of the draft keeps while it shows no message box. */
  readonly files?: ReadonlyArray<File>;
  /** Without it, the box takes only text. */
  readonly changeFiles?: (files: ReadonlyArray<File>) => void;
  readonly send: (draft: Draft) => void;
  readonly sending: boolean;
  /** Whether the message can't be sent yet, for example without a place to run. */
  readonly blocked?: boolean;
  /** What the button does while the box is empty. Without it, the button only sends. */
  readonly action?: BoxAction | undefined;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  /** The text of the empty box; by default it asks for a question or a follow-up. */
  readonly placeholder?: string;
  /** Names the box after who gets the message, in place of a placeholder and a line about its keys. */
  readonly label?: string;
  /** The controls beside the send button, such as where the message runs. */
  readonly controls?: ReactNode;
};

type ContextRingProps = { readonly context: ContextUsage };

const ContextRing = ({ context }: ContextRingProps) => {
  const detail = contextDetail(context);
  return (
    <TextTooltip text={detail} repeats>
      <ProgressRing
        value={context.used}
        max={context.window}
        aria-label={contextLabel}
        aria-valuetext={detail}
        tabIndex={0}
      />
    </TextTooltip>
  );
};

/**
 * The AI Elements prompt input on the Input Group: a message box that sends with Enter and takes
 * a new line with Shift+Enter, with file uploads by paste, drop, or file picker. While an agent runs
 * and the box is empty, the button acts on the agent; with text, it sends a message that queues.
 */
export const PromptInput = ({
  value,
  context,
  change,
  files = [],
  changeFiles,
  send,
  sending,
  blocked = false,
  action,
  inputRef,
  placeholder,
  label,
  controls,
}: PromptInputProps) => {
  const hint = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [tooLarge, setTooLarge] = useState(false);
  const empty = value.trim().length === 0 && files.length === 0;
  const add = (incoming: FileList) => {
    if (changeFiles === undefined || sending || incoming.length === 0) return;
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
        if (changeFiles === undefined || event.clipboardData.files.length === 0) return;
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
      {changeFiles !== undefined && (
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
      )}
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
                changeFiles?.(files.filter((_, position) => position !== index));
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
          aria-label={label ?? messageLabel}
          aria-describedby={label === undefined ? hint : undefined}
          placeholder={
            label ??
            composerPlaceholder(
              placeholder ?? (action === undefined ? messagePlaceholder : followUpPlaceholder),
            )
          }
          className="max-h-60 min-h-14"
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => sendOnEnter(event, () => event.currentTarget.form?.requestSubmit())}
        />
        <InputGroupAddon
          variant="composer"
          align={label === undefined ? "block-end" : "inline-end"}
          className="cursor-default self-end"
        >
          {changeFiles !== undefined && (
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
          )}
          {label === undefined && (
            <InputGroupText
              weight="normal"
              id={hint}
              className={empty ? "sr-only" : "max-sm:sr-only"}
            >
              {composerHint}
            </InputGroupText>
          )}
          <div className="ml-auto min-w-0">{controls}</div>
          {/* The ring stays beside the button when the controls take several lines. */}
          <div className="flex shrink-0 items-center gap-2 self-end">
            {context !== undefined && (
              <div className="size-5 shrink-0">
                {Option.isSome(context) && <ContextRing context={context.value} />}
              </div>
            )}
            <PromptAction
              action={empty && !sending ? action : undefined}
              sending={sending}
              disabled={empty || blocked}
              resumes={action?.kind === "resume"}
            />
          </div>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
};
