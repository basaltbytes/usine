import { ArrowUpIcon, StopIcon } from "@phosphor-icons/react";
import type { ContextUsage } from "@usine/core/agent/session";
import { type Ref, useId } from "react";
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
  readonly send: () => void;
  readonly sending: boolean;
  /** Cancels the running turn, or `undefined` when no turn runs or the member may not cancel. */
  readonly stop?: (() => void) | undefined;
  readonly stopping?: boolean;
  readonly inputRef?: Ref<HTMLTextAreaElement>;
  /** The text of the empty box; by default it asks for a question or a follow-up. */
  readonly placeholder?: string;
};

/**
 * The AI Elements prompt input on the Input Group: a message box that sends with Enter and takes
 * a new line with Shift+Enter, with one button in its bottom row. While a turn runs and the box is
 * empty, the button stops the turn; with text, it sends a message that queues after the turn.
 */
export const PromptInput = ({
  value,
  context,
  change,
  send,
  sending,
  stop,
  stopping = false,
  inputRef,
  placeholder,
}: PromptInputProps) => {
  const hint = useId();
  const empty = value.trim().length === 0;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (empty || sending) return;
        send();
        event.currentTarget.querySelector("textarea")?.focus();
      }}
    >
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
          {stop !== undefined && empty && !sending ? (
            <InputGroupButton
              appearance="round"
              type="button"
              variant="default"
              size="icon-sm"
              aria-label={stopping ? stoppingLabel : stopLabel}
              disabled={stopping}
              className="ml-auto pointer-coarse:size-11 max-sm:size-11"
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
              disabled={empty || sending}
              className="ml-auto pointer-coarse:size-11 max-sm:size-11"
            >
              {sending ? <Spinner /> : <ArrowUpIcon weight="bold" />}
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
};
