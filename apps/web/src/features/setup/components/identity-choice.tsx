import { GitHubIdentityKind } from "@usine/core/github-identity";
import type { PersonalOption } from "@usine/orchestrator/operator";
import { Schema } from "effect";
import { type ReactNode, useState } from "react";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "~/components/ui/field";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { CheckAgain, PersonalAccess } from "~/features/setup/components/personal-access";
import { identityChoice } from "~/features/setup/strings";

const isIdentity = Schema.is(GitHubIdentityKind);

/** What "Use my GitHub login" means, or why it isn't available. */
const personalDescription = (personal: PersonalOption) => {
  switch (personal._tag) {
    case "PersonalReady":
      return identityChoice.personalDetail(personal.login, personal.source);
    case "PersonalUnavailable":
      return personal.message;
    case "PersonalNotLocal":
      return identityChoice.notLocal(personal.worker, personal.kind);
  }
};

type IdentityChoiceProps = {
  readonly personal: PersonalOption;
  /** Whether the operator set an App aside to create another one, which selects the App. */
  readonly replaced: boolean;
  /** Whether setup is reading the token again. */
  readonly checking: boolean;
  readonly onCheck: () => void;
  /** Reads setup again once the personal identity is saved. */
  readonly onSaved: () => Promise<void>;
  /** The App form, shown while "Create a GitHub App" is selected. */
  readonly children: ReactNode;
};

/**
 * Offers the two ways usine acts on GitHub: the operator's own login, selected when usine can use
 * its token and no App was set aside, and a new GitHub App. Shows the action of the selected one.
 */
export const IdentityChoice = ({
  personal,
  replaced,
  checking,
  onCheck,
  onSaved,
  children,
}: IdentityChoiceProps) => {
  const [choice, setChoice] = useState<GitHubIdentityKind>(
    personal._tag === "PersonalReady" && !replaced ? "personal" : "app",
  );
  const notLocal = personal._tag === "PersonalNotLocal";
  return (
    <div className="space-y-6">
      <RadioGroup
        aria-label={identityChoice.label}
        value={choice}
        onValueChange={(value: GitHubIdentityKind) => {
          if (isIdentity(value)) setChoice(value);
        }}
      >
        <FieldLabel htmlFor="identity-personal">
          <Field orientation="horizontal" data-disabled={notLocal}>
            <FieldContent>
              <FieldTitle id="identity-personal-title">{identityChoice.personal}</FieldTitle>
              <FieldDescription id="identity-personal-description">
                {personalDescription(personal)}
              </FieldDescription>
            </FieldContent>
            <RadioGroupItem
              value="personal"
              id="identity-personal"
              disabled={notLocal}
              aria-labelledby="identity-personal-title"
              aria-describedby="identity-personal-description"
            />
          </Field>
        </FieldLabel>
        <FieldLabel htmlFor="identity-app">
          <Field orientation="horizontal">
            <FieldContent>
              <FieldTitle id="identity-app-title">{identityChoice.app}</FieldTitle>
              <FieldDescription id="identity-app-description">
                {identityChoice.appDetail}
              </FieldDescription>
            </FieldContent>
            <RadioGroupItem
              value="app"
              id="identity-app"
              aria-labelledby="identity-app-title"
              aria-describedby="identity-app-description"
            />
          </Field>
        </FieldLabel>
      </RadioGroup>
      {choice === "app" ? (
        children
      ) : personal._tag === "PersonalReady" ? (
        <PersonalAccess personal={personal} onSaved={onSaved} />
      ) : personal._tag === "PersonalUnavailable" ? (
        <CheckAgain checking={checking} onCheck={onCheck} />
      ) : null}
    </div>
  );
};
