import { WarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { usePlaces } from "~/hooks/use-places";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { setupRequiredTitle } from "~/lib/conversations/strings";

type SetupRequiredProps = { readonly reason: string };

export const SetupRequired = ({ reason }: SetupRequiredProps) => (
  <Alert variant="warning">
    <WarningIcon weight="fill" className="text-needs-you" />
    <AlertTitle>{setupRequiredTitle}</AlertTitle>
    <AlertDescription className="wrap-anywhere">{reason}</AlertDescription>
  </Alert>
);

/**
 * Says why the instance takes no message of this member: its supervisor isn't set up, or its
 * placement refuses them. Renders nothing while the instance takes them.
 */
export const SupervisorUnavailable = () => {
  const { data } = useQuery(conversationStatusQuery());
  if (data?.state === "setup-required") return <SetupRequired reason={data.reason ?? ""} />;
  const refusal = data?.refusal ?? null;
  return refusal === null ? null : <p className="text-sm text-muted-foreground">{refusal}</p>;
};

type PanelFooterProps = {
  /** Why this member can't post here, or `undefined` when they can. */
  readonly readOnly: string | undefined;
  /** Whether the conversation already runs on the member's computer, which takes its messages. */
  readonly onComputer?: boolean;
  readonly children: ReactNode;
};

/**
 * Renders the panel's foot: the setup reason while the supervisor takes no messages, the
 * read-only note for a member who can't post, or why the supervisor's placement doesn't take this
 * member's messages, or else `children`, the composer. A member whose computer can run the message
 * gets the composer whatever the instance takes.
 */
export const PanelFooter = ({ readOnly, onComputer = false, children }: PanelFooterProps) => {
  const status = useQuery(conversationStatusQuery());
  const places = usePlaces();
  const elsewhere = onComputer || (places.available && !places.instance.available);
  const refused = !elsewhere && (status.data?.refusal ?? null) !== null;
  const content =
    status.data?.state === "setup-required" && !elsewhere ? (
      <SupervisorUnavailable />
    ) : readOnly !== undefined ? (
      <p className="text-sm text-muted-foreground">{readOnly}</p>
    ) : refused ? (
      <SupervisorUnavailable />
    ) : !places.loaded ? null : (
      children
    );
  return content === null ? null : (
    <div className="shrink-0 border-t px-5 pt-4 pb-[max(--spacing(5),env(safe-area-inset-bottom))]">
      <div className="mx-auto w-full max-w-3xl">{content}</div>
    </div>
  );
};
