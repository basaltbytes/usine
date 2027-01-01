import type { WorkerName } from "@usine/core/worker";
import type { PluginName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import {
  type ConfigurationEntityKey,
  type ConfigurationRevisionNumber,
} from "@usine/core/configuration";
import {
  type ConfigurationDraft,
  type ConfigurationReplacement,
  ConfigurationSaveId,
  type LoopDraft,
  LoopPreviewRequest,
  ConfigurationWrite,
} from "@usine/api/configuration";
import { isApiError } from "@usine/api/errors";
import { agentsQuery } from "~/lib/configuration/queries";
import { deskQuery } from "~/lib/desk/queries";
import { runDetailKeys } from "~/lib/runs/queries";
import {
  infiniteQueryOptions,
  type MutationState,
  queryOptions,
  useMutation,
  useMutationState,
  useIsMutating,
  useQueryClient,
} from "@tanstack/react-query";
import type { LoopName } from "@usine/core/loop";
import type { ProjectId } from "@usine/core/project";
import { api } from "~/lib/api";
import { refreshQueries } from "~/lib/changes";
import { configurationQuery } from "~/lib/configuration/queries";
import { overviewQuery } from "~/lib/overview";
import { entityKey } from "~/features/configuration/lib/entities";
import { saveEntities, type EntitySave } from "~/features/configuration/lib/flow/save";

export const usePauseLoop = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ loop, paused }: { readonly loop: LoopName; readonly paused: boolean }) =>
      api((client) => client[paused ? "unpause" : "pause"]({ params: { loop } })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: configurationQuery().queryKey }),
        queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey }),
      ]),
  });
};

export const upgradeQuery = () =>
  queryOptions({
    queryKey: ["upgrade"] as const,
    queryFn: () => api((client) => client.upgradeStatus({})),
    meta: { refreshLabel: "Upgrades", read: { operation: "operator.upgradeStatus" } },
    staleTime: 30_000,
    retry: 3,
  });

const upgradeCheckKey = ["upgrade-check"] as const;

/**
 * Returns the state of the latest check for an upgrade, and a function to send one. The state comes
 * from the mutation cache, so it stays when Settings switches to its form and mounts the upgrades
 * again. A check is pending until the status is read again after it, also when the check fails.
 */
export const useUpgradeCheck = () => {
  const queryClient = useQueryClient();
  const queryKey = upgradeQuery().queryKey;
  // Also reads the status when Settings was closed during the check, so that it doesn't open again
  // with the earlier release.
  const refreshStatus = () => refreshQueries(queryClient, { queryKey, refetchType: "all" });
  const { mutate } = useMutation({
    mutationKey: upgradeCheckKey,
    mutationFn: () => api((client) => client.checkUpgrade()),
    // A read that started before the check can't have its result. Returns how often the status was
    // stored before the check.
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey });
      return queryClient.getQueryState(queryKey)?.dataUpdateCount;
    },
    // Another admin's request can arrive during the check, so a status read since it started can be
    // newer than the answer. Without one, the page keeps the answer if the next read fails.
    onSuccess: (answer, _, updatesBefore) => {
      if (queryClient.getQueryState(queryKey)?.dataUpdateCount === updatesBefore)
        queryClient.setQueryData(queryKey, answer);
      return refreshStatus();
    },
    // The server can have found a release even when its answer is lost.
    onError: refreshStatus,
  });
  const latest = useMutationState<MutationState<unknown>>({
    filters: { mutationKey: upgradeCheckKey, exact: true },
    select: ({ state }) => state,
  }).at(-1);
  return {
    isPending: latest?.status === "pending",
    error: latest?.error ?? null,
    send: () => mutate(),
  };
};

const configurationEditorKeys = ["configuration-editor"] as const;

export const entityQuery = (key: ConfigurationEntityKey) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "entity", key.kind, key.identifier],
    meta: { refreshLabel: "Configuration", read: { operation: "operator.configurationEntity" } },
    queryFn: () => api((client) => client.configurationEntity({ params: key })),
  });

/**
 * The server's reading of a draft of the entity `key`: its form JSON, its text, and the problems
 * of its schema. Nothing is stored.
 */
export const entityDraftQuery = (key: ConfigurationEntityKey, draft: ConfigurationDraft) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "draft", key.kind, key.identifier, draft],
    queryFn: ({ signal }) =>
      api((client) => client.draftConfigurationEntity({ params: key, payload: draft }), signal),
    retry: false,
    // The key holds the whole draft, and every edit makes a new one: drop old answers soon.
    gcTime: 30_000,
  });

/** The draft that a new entity `key` starts from. */
export const entityTemplateQuery = (key: ConfigurationEntityKey) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "template", key.kind, key.identifier],
    queryFn: () => api((client) => client.configurationTemplate({ params: key })),
  });

/**
 * The revision log, newest first, in pages of 50: every revision, the revisions that changed the
 * entity `key`, or, with `project`, the revisions that changed that project.
 */
export const revisionsQuery = (key?: ConfigurationEntityKey, project?: ProjectId) =>
  infiniteQueryOptions({
    queryKey: [...configurationEditorKeys, "history", key?.kind, key?.identifier, project],
    meta: { refreshLabel: "Configuration", read: { operation: "operator.configurationRevisions" } },
    initialPageParam: undefined,
    queryFn: ({ pageParam }: { readonly pageParam: ConfigurationRevisionNumber | undefined }) => {
      const filter = project === undefined ? { ...key } : { ...key, project };
      return api((client) =>
        client.configurationRevisions({
          query:
            pageParam === undefined
              ? { ...filter, limit: 50 }
              : { ...filter, before: pageParam, limit: 50 },
        }),
      );
    },
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

export const latestRevisionQuery = (key: ConfigurationEntityKey) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "latest-revision", key.kind, key.identifier],
    meta: { refreshLabel: "Configuration", read: { operation: "operator.configurationRevisions" } },
    queryFn: () => api((client) => client.configurationRevisions({ query: { ...key, limit: 1 } })),
  });

/**
 * A revision with the text of each change, or with `project`, its changes to that project, or
 * every change when none is to it.
 */
export const revisionQuery = (number: ConfigurationRevisionNumber, project?: ProjectId) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "revision", number, project],
    queryFn: () =>
      api((client) =>
        client.configurationRevision({
          params: { number },
          query: project === undefined ? {} : { project },
        }),
      ),
  });

type ConfigurationAction =
  | {
      readonly action: "save";
      readonly key: ConfigurationEntityKey;
      readonly payload: ConfigurationReplacement;
    }
  | {
      readonly action: "delete";
      readonly key: ConfigurationEntityKey;
      readonly payload: Pick<ConfigurationWrite, "expected" | "message">;
    }
  | {
      readonly action: "revert";
      readonly number: ConfigurationRevisionNumber;
      readonly payload: Pick<ConfigurationWrite, "expected" | "message">;
    };

export const useConfigurationWrite = () => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: ConfigurationAction) => {
      switch (request.action) {
        case "save":
          return api((client) =>
            client.replaceConfigurationEntity({ params: request.key, payload: request.payload }),
          );
        case "delete":
          return api((client) =>
            client.deleteConfigurationEntity({
              params: request.key,
              payload: ConfigurationWrite.make(request.payload),
            }),
          );
        case "revert":
          return api((client) =>
            client.revertConfigurationRevision({
              params: { number: request.number },
              payload: ConfigurationWrite.make(request.payload),
            }),
          );
      }
    },
    onSuccess: () =>
      Promise.all(
        [
          configurationEditorKeys,
          configurationQuery().queryKey,
          overviewQuery().queryKey,
          agentsQuery().queryKey,
          deskQuery().queryKey,
          runDetailKeys,
        ].map((queryKey) => client.invalidateQueries({ queryKey })),
      ),
    onError: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: configurationQuery().queryKey }),
        client.invalidateQueries({ queryKey: configurationEditorKeys }),
      ]),
  });
};

/**
 * Saves the labels, lanes, and loops that the Flow view changed, one after the other, and returns
 * each entity's result. It reads the configuration again before it resolves, so a saved entity
 * shows its stored value.
 */
export const useSaveEntities = () => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (saves: ReadonlyArray<EntitySave>) =>
      saveEntities(saves, {
        replace: (key, value, expected) =>
          api((operator) =>
            operator.replaceConfigurationEntity({
              params: key,
              payload: { value, expected, save: newConfigurationSaveId() },
            }),
          ).then(() => undefined),
        remove: (key, expected) =>
          api((operator) =>
            operator.deleteConfigurationEntity({
              params: key,
              payload: ConfigurationWrite.make({ expected, save: newConfigurationSaveId() }),
            }),
          ).then(() => undefined),
        read: async (key) => {
          try {
            const { value, number } = await client.fetchQuery({
              ...entityQuery(key),
              staleTime: 0,
            });
            return { value, number };
          } catch (error) {
            // An entity that doesn't exist reads as none, at the current revision.
            if (!isApiError(error, "configuration.not_found")) throw error;
            const { number } = await client.fetchQuery({
              ...configurationHeadQuery(),
              staleTime: 0,
            });
            return { value: null, number };
          }
        },
      }),
    onSettled: () =>
      Promise.all(
        [configurationEditorKeys, configurationQuery().queryKey, overviewQuery().queryKey].map(
          (queryKey) => client.invalidateQueries({ queryKey }),
        ),
      ),
  });
};

export const installationRepositoriesQuery = () =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "installation-repositories"],
    queryFn: () => api((client) => client.configurationRepositories({})),
  });

export const repositoryLabelsQuery = (repository: RepositoryName) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "labels", repository],
    queryFn: () => api((client) => client.configurationLabels({ params: { repository } })),
  });

export const loopCheckQuery = (draft: LoopDraft) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "loop-check", draft],
    queryFn: () => api((client) => client.checkLoop({ payload: draft })),
    retry: false,
    // The key holds the whole form, and every edit makes a new one: drop old checks soon.
    gcTime: 30_000,
  });

export const loopPreviewQuery = (draft: LoopPreviewRequest) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "loop-preview", draft],
    queryFn: () => api((client) => client.previewLoop({ payload: draft })),
    retry: false,
    staleTime: 0,
  });

export const useWorkerPreflight = (worker: WorkerName) => {
  const client = useQueryClient();
  const mutationKey = ["worker-preflight", worker];
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey,
    mutationFn: () => api((client) => client.runWorkerPreflight({ params: { worker } })),
    onSettled: () =>
      Promise.all(
        [configurationQuery().queryKey, overviewQuery().queryKey, deskQuery().queryKey].map(
          (queryKey) => client.invalidateQueries({ queryKey }),
        ),
      ),
  });
  return { ...mutation, isPending: pending };
};

/**
 * Returns a new ID for a configuration save: 16 random bytes in hex. Unlike `crypto.randomUUID`,
 * it works on an instance served over plain HTTP.
 */
export const newConfigurationSaveId = (): ConfigurationSaveId =>
  ConfigurationSaveId.make(
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  );

/** Polls the configuration saves that run now, for a save that takes a while. */
export const configurationWritesQuery = () =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "writes"],
    queryFn: () => api((client) => client.configurationWrites({})),
    refetchInterval: 1000,
    staleTime: 0,
    meta: {
      refreshLabel: "Configuration saves",
      read: { operation: "operator.configurationWrites" },
    },
  });

export const configurationHeadQuery = () =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "head"],
    queryFn: () => api((client) => client.configurationHead({})),
  });

/** The plugin `plugin`'s entry, or `null` when the instance has none, and the revision of the read. */
export const pluginEntryQuery = (plugin: PluginName) =>
  queryOptions({
    queryKey: [...configurationEditorKeys, "plugin-entry", plugin],
    meta: { refreshLabel: "Configuration", read: { operation: "operator.configurationEntity" } },
    // An entry that doesn't exist is data, not an error, so a read again keeps the last answer
    // while it runs, and the form that shows it stays mounted with its draft.
    queryFn: async () => {
      try {
        const entity = await api((client) =>
          client.configurationEntity({ params: entityKey("plugin", plugin) }),
        );
        return { entity, number: entity.number };
      } catch (error) {
        if (!isApiError(error, "configuration.not_found")) throw error;
        const { number } = await api((client) => client.configurationHead({}));
        return { entity: null, number };
      }
    },
  });

export const workersQuery = () =>
  queryOptions({
    queryKey: ["configuration", "workers"] as const,
    queryFn: () => api((client) => client.workers()),
    staleTime: 30_000,
    meta: { refreshLabel: "Workers", read: { operation: "operator.workers" } },
  });

/** The plugins of the instance: how the server loaded each, its manifest, and its last preflight. */
export const pluginsQuery = () =>
  queryOptions({
    queryKey: ["configuration", "plugins"] as const,
    queryFn: () => api((client) => client.configurationPlugins()),
    staleTime: 30_000,
    meta: { refreshLabel: "Plugins", read: { operation: "operator.configurationPlugins" } },
  });

/** Runs the preflight of the plugin `plugin` now, then reads the plugins again. */
export const usePluginPreflight = (plugin: PluginName) => {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["plugin-preflight", plugin],
    mutationFn: () => api((client) => client.runPluginPreflight({ params: { name: plugin } })),
    onSettled: () => client.invalidateQueries({ queryKey: pluginsQuery().queryKey }),
  });
};
