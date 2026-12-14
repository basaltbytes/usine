import type { KeyboardEvent } from "react";

/** Leaves Shift+Enter and input method confirmation to the textarea. */
export const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>, send: () => void) => {
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  send();
};
