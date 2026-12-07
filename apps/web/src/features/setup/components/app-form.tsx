import { WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { RepositoryName } from "@usine/core/repository";
import type { GitHubAccount } from "@usine/github/account";
import { Option } from "effect";
import { useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { manifestMutationKey, prepareManifest } from "~/features/setup/queries";
import { appName, createApp, creatingApp, organizationLabel } from "~/features/setup/strings";
import { organizationGuidance, suggestedOrganization } from "~/features/setup/utils/organization";
import { rejectionMessage } from "~/lib/api";

/** Posts `manifest` to GitHub's App creation form at `action`, which leaves the page. */
const submitToGitHub = ({ action, manifest }: { action: string; manifest: string }) => {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = action;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = manifest;
  form.append(input);
  document.body.append(form);
  form.requestSubmit();
  form.remove();
};

type AppFormProps = {
  /** The accounts that own the registry repositories, in registry order. */
  readonly owners: ReadonlyArray<GitHubAccount>;
  readonly repositories: ReadonlyArray<RepositoryName>;
  readonly disabled: boolean;
};

export const AppForm = ({ owners, repositories, disabled }: AppFormProps) => {
  const [name, setName] = useState("usine");
  const [organization, setOrganization] = useState(() => suggestedOrganization(owners));
  const create = useMutation({
    mutationKey: manifestMutationKey,
    mutationFn: () => prepareManifest(name, organization),
    onSuccess: submitToGitHub,
  });
  const guidance = organizationGuidance(owners, repositories);
  const warning = Option.getOrUndefined(guidance.warning);
  const link = Option.getOrUndefined(guidance.link);
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        create.mutate();
      }}
    >
      {create.error !== null && <ErrorAlert message={rejectionMessage(create.error)} />}
      <div className="space-y-2">
        <Label htmlFor="app-name">{appName}</Label>
        <Input
          id="app-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={34}
          autoComplete="off"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="app-organization">{organizationLabel}</Label>
        <Input
          id="app-organization"
          value={organization}
          onChange={(event) => setOrganization(event.target.value)}
          autoComplete="off"
          aria-describedby={
            warning === undefined ? "organization-hint" : "organization-hint organization-warning"
          }
        />
        <p id="organization-hint" className="text-sm text-muted-foreground">
          {guidance.hint}
          {link !== undefined && (
            <>
              {" "}
              <a
                href={link.url}
                target="_blank"
                rel="noreferrer"
                className="text-primary underline underline-offset-4"
              >
                {link.label}
              </a>
            </>
          )}
        </p>
        {warning !== undefined && (
          <Alert variant="warning" role="status" id="organization-warning">
            <WarningIcon weight="fill" className="text-needs-you" />
            <AlertDescription>{warning}</AlertDescription>
          </Alert>
        )}
      </div>
      <Button type="submit" disabled={create.isPending || disabled}>
        {create.isPending ? creatingApp : createApp}
      </Button>
    </form>
  );
};
