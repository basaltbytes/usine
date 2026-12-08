import { useMutation } from "@tanstack/react-query";
import type { PersonalOption } from "@usine/orchestrator/operator";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { CheckAgain, PersonalAccess } from "~/features/setup/components/personal-access";
import { chooseIdentity } from "~/features/setup/queries";
import { identityChoice, saving } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";

type PersonalCardProps = {
  /** The account of the operator's token, or why usine can't use the token. */
  readonly personal: Exclude<PersonalOption, { readonly _tag: "PersonalNotLocal" }>;
  /** Whether setup is reading the token again. */
  readonly checking: boolean;
  readonly onCheck: () => void;
  /** Reads setup again once a choice is saved. */
  readonly onSaved: () => Promise<void>;
};

/**
 * The personal identity that the configuration sets: the account to continue as, or why usine
 * can't use the token, with the way to a GitHub App instead.
 */
export const PersonalCard = ({ personal, checking, onCheck, onSaved }: PersonalCardProps) => {
  const switchToApp = useMutation({
    mutationFn: () => chooseIdentity("app"),
    onSuccess: () => onSaved(),
  });
  return (
    <div className="space-y-6">
      <section className="space-y-4" aria-labelledby="personal-identity-title">
        <div className="space-y-1">
          <h3 id="personal-identity-title" className="text-md font-semibold">
            {identityChoice.personal}
          </h3>
          {personal._tag === "PersonalReady" && (
            <p className="text-sm text-muted-foreground">
              {identityChoice.personalDetail(personal.login, personal.source)}
            </p>
          )}
        </div>
        {personal._tag === "PersonalReady" ? (
          <PersonalAccess personal={personal} onSaved={onSaved} />
        ) : (
          <>
            <ErrorAlert message={personal.message} />
            <CheckAgain checking={checking} onCheck={onCheck} />
          </>
        )}
      </section>
      <div className="space-y-3 border-t pt-5">
        {switchToApp.error !== null && <ErrorAlert message={rejectionMessage(switchToApp.error)} />}
        <Button
          variant="outline"
          disabled={switchToApp.isPending}
          onClick={() => switchToApp.mutate()}
        >
          {switchToApp.isPending ? saving : identityChoice.appInstead}
        </Button>
      </div>
    </div>
  );
};
