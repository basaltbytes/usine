import { useIsMutating, useMutation } from "@tanstack/react-query";
import type { RepositoryName } from "@usine/core/repository";
import type { GitHubAccount } from "@usine/github/account";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { AppForm } from "~/features/setup/components/app-form";
import { manifestMutationKey } from "~/features/setup/queries";
import {
  credentialsLabel,
  restore as restoreLabel,
  restoreHelp,
  restoreTitle,
  saving,
} from "~/features/setup/strings";
import { suggestedOrganization } from "~/features/setup/utils/organization";
import { Acknowledged, authRequest } from "~/lib/auth";
import { rejectionMessage } from "~/lib/api";

type AppSetupProps = {
  /** The accounts that own the registry repositories, in registry order. */
  readonly owners: ReadonlyArray<GitHubAccount>;
  readonly repositories: ReadonlyArray<RepositoryName>;
  /** Whether App creation started and its credentials are missing, which opens the restore form. */
  readonly recovering: boolean;
  /** Reads setup again once the credentials are saved. */
  readonly onRestored: () => Promise<void>;
};

/** Creates a GitHub App on GitHub, or restores the credentials of an App that exists. */
export const AppSetup = ({ owners, repositories, recovering, onRestored }: AppSetupProps) => {
  const [credentials, setCredentials] = useState("");
  const creating = useIsMutating({ mutationKey: manifestMutationKey }) > 0;
  const save = useMutation({
    mutationFn: () =>
      authRequest("/api/setup/restore", Acknowledged, { method: "POST", body: { credentials } }),
    onSuccess: async () => {
      setCredentials("");
      await onRestored();
    },
  });
  return (
    <div className="space-y-8">
      <AppForm
        key={suggestedOrganization(owners)}
        owners={owners}
        repositories={repositories}
        disabled={save.isPending}
      />
      <details className="space-y-4 border-t pt-5" open={recovering}>
        <summary className="cursor-pointer text-md font-medium">{restoreTitle}</summary>
        <p className="text-sm text-muted-foreground">{restoreHelp}</p>
        {save.error !== null && <ErrorAlert message={rejectionMessage(save.error)} />}
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Label htmlFor="app-credentials">{credentialsLabel}</Label>
          <Textarea
            id="app-credentials"
            value={credentials}
            onChange={(event) => setCredentials(event.target.value)}
            required
            autoComplete="off"
            spellCheck={false}
            rows={7}
          />
          <Button type="submit" disabled={save.isPending || creating}>
            {save.isPending ? saving : restoreLabel}
          </Button>
        </form>
      </details>
    </div>
  );
};
