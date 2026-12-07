import { KeyIcon } from "@phosphor-icons/react";
import type { PersonalTokenView } from "@usine/orchestrator/operator";
import { personalTokenLine, readByHookLine } from "~/lib/runs/strings";

type PersonalTokenLineProps = { readonly token: PersonalTokenView | null };

/**
 * Renders the scope of the operator's GitHub token, which a personal identity gives every
 * attempt, and for `permissions: read` that only the pre-push hook stops pushes. Renders nothing
 * for the App, whose tokens open one repository and expire within an hour.
 */
export const PersonalTokenLine = ({ token }: PersonalTokenLineProps) => {
  if (token === null) return null;
  return (
    <span className="inline-flex basis-full items-start gap-1.5 text-xs text-muted-foreground">
      <KeyIcon aria-hidden="true" className="mt-0.5 size-[1em] shrink-0 text-faint" />
      <span className="flex flex-col">
        <span>{personalTokenLine(token.login)}</span>
        {token.permissions === "read" && <span>{readByHookLine}</span>}
      </span>
    </span>
  );
};
