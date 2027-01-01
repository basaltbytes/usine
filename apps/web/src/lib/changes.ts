import {
  type QueryClient,
  type InvalidateQueryFilters,
  queryOptions,
  skipToken,
} from "@tanstack/react-query";
import { UsineApi } from "@usine/api";
import { ChangeNotice, isStaleAfter, type ReadKey, staleness } from "@usine/api/changes";
import type { ProjectId } from "@usine/core/project";
import { allowPageRecovery } from "./page-recovery";
import { changeStream, type ChangeStream } from "./stream";

/**
 * The contract read of a query: its operation, as a key of the contract's staleness table, and
 * the path parameters that the table's rules name.
 */
export interface QueryRead {
  readonly operation: ReadKey<typeof UsineApi>;
  readonly params?: Readonly<Record<string, string>>;
}

type QueryMeta = { readonly projectId?: ProjectId } & (
  | { readonly refreshLabel: string; readonly read: QueryRead }
  | { readonly refreshLabel?: never; readonly read?: never }
);

declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: QueryMeta;
  }
}

const table = staleness(UsineApi);

/** Returns what makes the read of a query stale, or undefined for a query that names none. */
const stalenessOf = (read: QueryRead | undefined) =>
  read === undefined ? undefined : table.get(read.operation);

export type ConnectionState = "connecting" | "connected" | "disconnected";

export const connectionQuery = () =>
  queryOptions({
    queryKey: ["changes-connection"] as const,
    queryFn: skipToken,
    initialData: (): ConnectionState => "connecting",
    staleTime: Infinity,
    gcTime: Infinity,
  });

/**
 * Invalidates the queries that match `filters`. A query that is being read is invalidated when that
 * read ends, because the read can have started before the change. Only active queries are read again,
 * unless `refetchType` says otherwise. Resolves when the reads end, also when they fail.
 */
export const refreshQueries = (
  client: QueryClient,
  { refetchType = "active", ...filters }: InvalidateQueryFilters,
) =>
  Promise.all(
    client
      .getQueryCache()
      .findAll(filters)
      .map((query) => {
        const refresh = () =>
          client.invalidateQueries(
            { predicate: (candidate) => candidate === query, refetchType },
            { cancelRefetch: false },
          );
        const pending = query.state.fetchStatus === "fetching" ? query.promise : undefined;
        return pending === undefined ? refresh() : pending.then(refresh, refresh);
      }),
  );

/** Invalidates the queries whose contract read the notice makes stale. */
export const invalidateChanges = (client: QueryClient, notice: ChangeNotice) =>
  refreshQueries(client, {
    predicate: (query) => {
      const read = query.meta?.read;
      const entry = stalenessOf(read);
      return entry !== undefined && isStaleAfter(entry, read?.params ?? {}, notice);
    },
  });

/**
 * Reads again every active query whose contract read a change can make stale, and marks the
 * inactive ones stale; resolves when the reads end. For an action whose effects the client can't
 * name, such as an operation's.
 */
export const refreshReads = (client: QueryClient) =>
  client.invalidateQueries({
    predicate: (query) => {
      const entry = stalenessOf(query.meta?.read);
      return entry !== undefined && entry !== "never";
    },
  });

/** Opens the app's one subscription and refreshes active reads every minute during disconnection. */
export const connectChanges = (client: QueryClient, stream: ChangeStream = changeStream) => {
  let fallback: ReturnType<typeof setInterval> | undefined;
  let active = true;
  const scheduleRollover = (): ReturnType<typeof setTimeout> => {
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return setTimeout(() => {
      void refreshQueries(client, {
        predicate: (query) => {
          const entry = stalenessOf(query.meta?.read);
          return entry !== undefined && entry !== "never" && entry.utcDayRollover;
        },
      });
      rollover = scheduleRollover();
    }, midnight - now.getTime());
  };
  let rollover = scheduleRollover();
  const state = (value: "connected" | "disconnected") => {
    if (!active) return;
    client.setQueryData(connectionQuery().queryKey, value);
    if (value === "connected") {
      if (fallback !== undefined) clearInterval(fallback);
      fallback = undefined;
      return;
    }
    allowPageRecovery(client);
    if (fallback === undefined) {
      fallback = setInterval(() => {
        void client.invalidateQueries({
          predicate: (query) => query.isActive() && query.meta?.refreshLabel !== undefined,
        });
      }, 60_000);
    }
  };
  state("disconnected");
  const close = stream.connect({
    state,
    notice: (notice) => {
      if (active) void invalidateChanges(client, notice);
    },
  });
  return () => {
    active = false;
    close();
    if (fallback !== undefined) clearInterval(fallback);
    clearTimeout(rollover);
  };
};
