import { ShieldWarningIcon } from "@phosphor-icons/react";
import type { Message } from "@usine/core/message";
import { Alert, AlertDescription } from "~/components/ui/alert";

type PluginTrustProps = { readonly trust: Message };

/** States what installing a plugin means for the instance, in the server's words. */
export const PluginTrust = ({ trust }: PluginTrustProps) => (
  <Alert variant="warning" role="note" className="max-w-3xl">
    <ShieldWarningIcon weight="fill" className="text-needs-you" aria-hidden="true" />
    <AlertDescription>{trust.message}</AlertDescription>
  </Alert>
);
