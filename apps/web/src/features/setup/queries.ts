import { activationFailed, supervisorCopy } from "./strings";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { queryOptions } from "@tanstack/react-query";
import { ConfigurationEntityId } from "@usine/core/configuration";
import { ManifestRequest } from "@usine/api/setup";
import { Effect, Schema } from "effect";
import type { SupervisorDraft } from "~/components/configuration/supervisor-fields";
import { api, readSession, setupApi } from "~/lib/api";
import { withBrain } from "~/lib/configuration/brain";
import { objectValue } from "~/lib/configuration/json";

export const setupQuery = () =>
  queryOptions({
    queryKey: ["setup"],
    queryFn: () => setupApi((client) => client.status()),
    retry: 3,
    retryDelay: 1000,
  });
/** The key of the mutation that prepares the App manifest. */
export const manifestMutationKey = ["setup", "manifest"];

/**
 * Saves how usine acts on GitHub. A saved personal identity also signs the browser in as its
 * account; one that can't use a registry repository saves nothing and lists the repositories.
 */
export const chooseIdentity = async (identity: GitHubIdentityKind) => {
  const result = await setupApi((client) => client.identity({ payload: { identity } }));
  // Saving the personal account replaces the setup cookie with a member session.
  if (identity === "personal" && result._tag === "Saved") await readSession();
  return result;
};
/** Moves the saved App credentials to a backup file, so that setup offers a new App. */
export const replaceApp = () => setupApi((client) => client.replaceApp());
export const prepareManifest = (name: string, organization: string) =>
  setupApi((client) =>
    Schema.decodeEffect(ManifestRequest)(
      organization === "" ? { name } : { name, organization },
    ).pipe(Effect.flatMap((payload) => client.manifest({ payload }))),
  );

/** Whether the server serves the active runtime, as it does after Open usine. */
export const runtimeQuery = () =>
  queryOptions({
    queryKey: ["setup-runtime"],
    queryFn: () => setupApi((client) => client.runtime()).then(({ ready }) => ready),
  });

const settingsKey = { kind: "settings", identifier: ConfigurationEntityId.make("instance") };

/**
 * Saves `supervisor` as `settings.supervisor` on the settings entity that it reads first, so the
 * write expects that entity's revision.
 */
export const saveSupervisor = async (supervisor: SupervisorDraft) => {
  const entity = await api((client) => client.configurationEntity({ params: settingsKey }));
  const value = objectValue(entity.value);
  const settings = objectValue(value.settings);
  return api((client) =>
    client.replaceConfigurationEntity({
      params: settingsKey,
      payload: {
        value: {
          ...value,
          settings: {
            ...settings,
            supervisor: withBrain(objectValue(settings.supervisor), supervisor),
          },
        },
        expected: entity.number,
        message: supervisorCopy.saveMessage,
      },
    }),
  );
};

export const activateInstance = async () => {
  await setupApi((client) => client.activate());
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await setupApi((client) => client.runtime()).then(
      (result) => result.ready,
      () => false,
    );
    if (ready) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(activationFailed);
};
