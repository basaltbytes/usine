import { useEffect, useRef, useState } from "react";

/** How long a control says that it copied. */
const COPIED_MS = 1_500;

/**
 * Returns a function that copies `value` to the clipboard, and whether it just did. `copied` stays
 * false if the system refuses the clipboard.
 */
export const useCopied = (value: string) => {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Cancel the feedback timer when the control unmounts.
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return { copied, copy: () => void copy() };
};
