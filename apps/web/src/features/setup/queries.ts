import { activationFailed, supervisorCopy } from "./strings";
import { SetupIdentityOutcome, SetupState } from "@usine/orchestrator/operator";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { queryOptions } from "@tanstack/react-query";
import { ConfigurationEntityId } from "@usine/config/configuration";
import { Schema } from "effect";
import type { SupervisorDraft } from "~/components/configuration/supervisor-fields";
import { api } from "~/lib/api";
import { objectValue } from "~/lib/configuration/json";
import { authRequest, Acknowledged } from "~/lib/auth";

export const setupQuery = () =>
  queryOptions({
    queryKey: ["setup"],
    queryFn: () => authRequest("/api/setup", SetupState),
    retry: 3,
    retryDelay: 1000,
  });
/** The key of the mutation that prepares the App manifest. */
export const manifestMutationKey = ["setup", "manifest"];

/**
 * Saves how usine acts on GitHub. A saved personal identity also signs the browser in as its
 * account; one that can't use a registry repository saves nothing and lists the repositories.
 */
export const chooseIdentity = (identity: GitHubIdentityKind) =>
  authRequest("/api/setup/identity", SetupIdentityOutcome, {
    method: "POST",
    body: { identity },
  });
/** Moves the saved App credentials to a backup file, so that setup offers a new App. */
export const replaceApp = () =>
  authRequest("/api/setup/replace-app", Acknowledged, { method: "POST" });
export const prepareManifest = (name: string, organization: string) =>
  authRequest(
    "/api/setup/manifest",
    Schema.Struct({ action: Schema.String, manifest: Schema.String }),
    { method: "POST", body: organization === "" ? { name } : { name, organization } },
  );

const RuntimeState = Schema.Struct({ ready: Schema.Boolean });

/** Whether the server serves the active runtime, as it does after Open usine. */
export const runtimeQuery = () =>
  queryOptions({
    queryKey: ["setup-runtime"],
    queryFn: () => authRequest("/api/setup/runtime", RuntimeState).then(({ ready }) => ready),
  });

const settingsKey = { kind: "settings", identifier: ConfigurationEntityId.make("instance") };

/**
 * Saves `supervisor` as `settings.supervisor` on the settings entity that it reads first, so the
 * write expects that entity's revision.
 */
export const saveSupervisor = async (supervisor: SupervisorDraft) => {
  const entity = await api((client) => client.configurationEntity({ params: settingsKey }));
  const value = objectValue(entity.value);
  return api((client) =>
    client.replaceConfigurationEntity({
      params: settingsKey,
      payload: {
        value: { ...value, settings: { ...objectValue(value.settings), supervisor } },
        expected: entity.number,
        message: supervisorCopy.saveMessage,
      },
    }),
  );
};

export const activateInstance = async () => {
  await authRequest("/api/setup/activate", Acknowledged, { method: "POST" });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await authRequest("/api/setup/runtime", RuntimeState).then(
      (result) => result.ready,
      () => false,
    );
    if (ready) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(activationFailed);
};
