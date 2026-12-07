import { WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { PersonalOption } from "@usine/orchestrator/operator";
import { ErrorAlert } from "~/components/error-alert";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Item, ItemContent, ItemGroup } from "~/components/ui/item";
import { chooseIdentity } from "~/features/setup/queries";
import { checking as checkingLabel, identityChoice } from "~/features/setup/strings";
import { rejectionMessage } from "~/lib/api";

type PersonalReady = Extract<PersonalOption, { readonly _tag: "PersonalReady" }>;

type PersonalAccessProps = {
  readonly personal: PersonalReady;
  /** Reads setup again once the personal identity is saved. */
  readonly onSaved: () => Promise<void>;
};

/**
 * Saves the personal identity of `personal.login`, which also signs the browser in as that account,
 * or lists the registry repositories that the account can't use.
 */
export const PersonalAccess = ({ personal, onSaved }: PersonalAccessProps) => {
  const save = useMutation({
    mutationFn: () => chooseIdentity("personal"),
    onSuccess: async (outcome) => {
      if (outcome._tag === "Saved") await onSaved();
    },
  });
  const refused = save.data?._tag === "AccessRefused" ? save.data.repositories : [];
  return (
    <div className="space-y-4">
      {personal.workflows === "withheld" && (
        <Alert variant="warning" role="status">
          <WarningIcon weight="fill" className="text-needs-you" />
          <AlertDescription>{identityChoice.workflowsWithheld(personal.source)}</AlertDescription>
        </Alert>
      )}
      {save.error !== null && <ErrorAlert message={rejectionMessage(save.error)} />}
      {refused.length > 0 && (
        <section className="space-y-3" aria-labelledby="refused-repositories-title">
          <h3 id="refused-repositories-title" className="text-md font-semibold">
            {identityChoice.refused}
          </h3>
          <ItemGroup variant="panel">
            {refused.map(({ repository, message }) => (
              <Item key={repository} variant="row" role="listitem">
                <ItemContent className="min-w-0">
                  <p className="font-medium wrap-anywhere">{repository}</p>
                  <p className="text-muted-foreground wrap-anywhere">{message}</p>
                </ItemContent>
              </Item>
            ))}
          </ItemGroup>
        </section>
      )}
      <Button disabled={save.isPending} onClick={() => save.mutate()}>
        {save.isPending ? identityChoice.checkingAccess : identityChoice.continueAs(personal.login)}
      </Button>
    </div>
  );
};

type CheckAgainProps = {
  /** Whether setup is reading the token again. */
  readonly checking: boolean;
  readonly onCheck: () => void;
};

/** Reads the operator's token again, after the operator fixed what the message says. */
export const CheckAgain = ({ checking, onCheck }: CheckAgainProps) => (
  <Button variant="outline" disabled={checking} onClick={onCheck}>
    {checking ? checkingLabel : identityChoice.checkAgain}
  </Button>
);
