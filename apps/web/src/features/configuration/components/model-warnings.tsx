import { WarningIcon } from "@phosphor-icons/react";
import type { AgentFileView } from "@usine/api/configuration";
import { plainText } from "@usine/core/message";
import { TextTooltip } from "~/components/text-tooltip";
import { Alert, AlertDescription } from "~/components/ui/alert";

type ModelWarningProps = { readonly warnings: AgentFileView["modelWarnings"] };

/** A warning mark whose tooltip has the server's sentences; nothing without a warning. */
export const ModelWarningMark = ({ warnings }: ModelWarningProps) => {
  if (warnings.length === 0) return null;
  const text = warnings.map(({ message }) => plainText(message)).join(" ");
  return (
    <TextTooltip text={text} repeats>
      <span role="img" aria-label={text} tabIndex={0} className="inline-flex shrink-0">
        <WarningIcon weight="fill" className="size-3 text-warning" />
      </span>
    </TextTooltip>
  );
};

/** The server's sentences above an agent's form; nothing without a warning. */
export const ModelWarningAlert = ({ warnings }: ModelWarningProps) =>
  warnings.length > 0 && (
    <Alert variant="warning" role="status">
      <WarningIcon weight="fill" className="text-needs-you" />
      <AlertDescription>
        {warnings.map(({ message }) => (
          <p key={message}>{plainText(message)}</p>
        ))}
      </AlertDescription>
    </Alert>
  );
