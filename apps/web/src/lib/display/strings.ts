import type { Entry, NoticeSeverity } from "@usine/core/display";
import type { StreamName } from "@usine/core/plugin";

/** Names a notice's severity beside its icon, so that colour is never the only signal. */
export const severityLabel = {
  information: "Information",
  warning: "Warning",
  error: "Error",
} as const satisfies Record<NoticeSeverity, string>;

/** Tells screen readers that a button opens an address, such as a GitHub page, in a new tab. */
export const opensInNewTab = "(opens in a new tab)";

/** Asks the person to confirm an operation that a block describes, named by its button's label. */
export const confirmOperationTitle = (label: string) => `${label}?`;
export const confirmOperationDescription = "usine runs this action when you confirm it.";
export const keepOperationLabel = "Go back";

/** Names the state of an entry beside its icon. */
export const entryStateLabel = {
  done: "Done",
  failed: "Failed",
} as const satisfies Record<Entry["state"], string>;

/** Says whether the settings hold a secret, whose value the server never sends. */
export const secretSetPlaceholder = "A value is set. Type to replace it.";
export const secretUnsetPlaceholder = "No value set";
/** Explains a list field, whose values are one per line. */
export const listHelp = "One value per line.";
/** Explains an expression field, and names the stream whose payload it reads when the form has one. */
export const expressionHelp = (stream: StreamName | undefined) =>
  stream === undefined
    ? "A CEL expression."
    : `A CEL expression on the payload of the ${stream} stream.`;
/** Refuses an operation's call in a web UI that has no route to call it through. */
export const operationsUnavailable = "This version of usine can't run this action yet.";
