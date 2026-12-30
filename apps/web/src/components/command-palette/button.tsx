import { useId, type ComponentProps } from "react";
import { Button } from "~/components/ui/button";
import { usePageCommands } from "./context";

type CommandButtonProps = ComponentProps<typeof Button> & { readonly command: string };

/**
 * Invokes the existing button so form validation and confirmation controls also apply in the
 * palette. It finds the button by ID, so the button's ref stays free for a tooltip around it. The
 * palette leaves out a disabled button, also one that `aria-disabled` keeps focusable.
 */
export const CommandButton = ({ command, disabled, id, ...props }: CommandButtonProps) => {
  const generated = useId();
  const buttonId = id ?? generated;
  usePageCommands(
    disabled === true || props["aria-disabled"] === true
      ? []
      : [
          {
            label: command,
            run: () => {
              const button = document.getElementById(buttonId);
              if (button instanceof HTMLButtonElement && !button.matches(":disabled")) {
                button.focus();
                button.click();
              }
            },
          },
        ],
  );
  return <Button {...props} id={buttonId} disabled={disabled} />;
};
