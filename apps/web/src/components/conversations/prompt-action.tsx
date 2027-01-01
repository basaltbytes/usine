import { ArrowUpIcon, type Icon, PauseIcon, PlayIcon, StopIcon } from "@phosphor-icons/react";
import type { ComponentProps } from "react";
import { TextTooltip } from "~/components/text-tooltip";
import { InputGroupButton } from "~/components/ui/input-group";
import { Spinner } from "~/components/ui/spinner";
import { sendLabel, sendingLabel, stopLabel, stoppingLabel } from "~/lib/conversations/strings";
import { pauseLabel, resumeLabel, sendAndResumeLabel } from "~/lib/runs/strings";
import { pauseKeys } from "~/lib/strings";

/** What the button does while the box is empty. */
export interface BoxAction {
  readonly kind: "stop" | "pause" | "resume";
  /** Whether the action was asked for and hasn't happened yet. */
  readonly busy: boolean;
  readonly run: () => void;
}

interface ActionLook {
  readonly label: string;
  readonly busyLabel: string;
  readonly icon: Icon;
  readonly variant: ComponentProps<typeof InputGroupButton>["variant"];
  /** Whether the button shows its label, because an agent waits for it. */
  readonly words: boolean;
  readonly keys: typeof pauseKeys | undefined;
}

const looks = {
  stop: {
    label: stopLabel,
    busyLabel: stoppingLabel,
    icon: StopIcon,
    variant: "default",
    words: false,
    keys: undefined,
  },
  pause: {
    label: pauseLabel,
    busyLabel: pauseLabel,
    icon: PauseIcon,
    variant: "secondary",
    words: false,
    keys: pauseKeys,
  },
  resume: {
    label: resumeLabel,
    busyLabel: resumeLabel,
    icon: PlayIcon,
    variant: "default",
    words: true,
    keys: pauseKeys,
  },
} satisfies Record<BoxAction["kind"], ActionLook>;

type FaceProps = Omit<ComponentProps<typeof InputGroupButton>, "size" | "appearance"> & {
  readonly label: string;
  readonly words: boolean;
  readonly busy: boolean;
  readonly icon: Icon;
  readonly filled: boolean;
};

/** A round icon, or the icon with its label. */
const Face = ({ label, words, busy, icon: Glyph, filled, ...props }: FaceProps) => (
  <InputGroupButton
    {...props}
    {...(words
      ? { size: "sm", className: "gap-1.5 pointer-coarse:h-11 max-sm:h-11" }
      : {
          size: "icon-sm",
          appearance: "round",
          "aria-label": label,
          className: "pointer-coarse:size-11 max-sm:size-11",
        })}
  >
    {busy ? <Spinner /> : <Glyph weight={filled ? "fill" : "bold"} aria-hidden="true" />}
    {words && label}
  </InputGroupButton>
);

type PromptActionProps = {
  /** What the button does in place of sending, or `undefined` while it sends. */
  readonly action: BoxAction | undefined;
  readonly sending: boolean;
  readonly disabled: boolean;
  /** Whether the message also lets an agent go on that waits for the operator. */
  readonly resumes: boolean;
};

/** The one button at the end of a message box: it sends the text, or acts on the agent without one. */
export const PromptAction = ({ action, sending, disabled, resumes }: PromptActionProps) => {
  if (action === undefined) {
    const label = sending ? sendingLabel : resumes ? sendAndResumeLabel : sendLabel;
    return (
      <TextTooltip text={label} repeats>
        <Face
          type="submit"
          variant="default"
          disabled={disabled || sending}
          label={label}
          words={resumes}
          busy={sending}
          icon={ArrowUpIcon}
          filled={false}
        />
      </TextTooltip>
    );
  }
  const look = looks[action.kind];
  const label = action.busy ? look.busyLabel : look.label;
  return (
    <TextTooltip text={look.keys === undefined ? label : `${label} (${look.keys.shown})`} repeats>
      <Face
        type="button"
        variant={look.variant}
        disabled={action.busy}
        label={label}
        words={look.words}
        busy={action.busy}
        icon={look.icon}
        filled={action.kind === "stop"}
        aria-keyshortcuts={look.keys?.aria}
        onClick={(event) => {
          // The second click of a double-click lands here, because this button took the place of the
          // one that the first click pressed.
          if (event.detail > 1) return;
          const form = event.currentTarget.form;
          action.run();
          // A key press (detail 0) disables the focused button, so focus goes to the box.
          if (event.detail === 0) form?.querySelector("textarea")?.focus();
        }}
      />
    </TextTooltip>
  );
};
