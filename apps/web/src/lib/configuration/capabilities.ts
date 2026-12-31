import { queryOptions, useQuery } from "@tanstack/react-query";
import type { HarnessPresentation } from "@usine/core/agent";
import type { Harness } from "@usine/core/agent/brain";
import { type BillingPool, declaredPool } from "@usine/core/agent/pool";
import type { StreamView } from "@usine/api/configuration";
import { Option } from "effect";
import { api } from "~/lib/api";

export const capabilitiesQuery = () =>
  queryOptions({
    queryKey: ["configuration-capabilities"],
    queryFn: () => api((client) => client.configurationCapabilities({})),
    staleTime: Infinity,
  });

/** How a client shows a harness: its label and its mark, if any. */
export type HarnessShown = Pick<HarnessPresentation, "label" | "mark">;

/**
 * Returns a harness's label and mark: its ID and no mark until the capabilities load, or for a
 * harness that they don't list, such as a removed harness on an old run.
 */
export const useHarnessShown = () => {
  const { data } = useQuery(capabilitiesQuery());
  return (id: Harness): HarnessShown =>
    data?.harnessDetails.find((descriptor) => descriptor.id === id) ?? { label: id, mark: null };
};

/** Returns a harness's label, or its ID until the capabilities load or for an unlisted harness. */
export const useHarnessLabel = () => {
  const shown = useHarnessShown();
  return (id: Harness): string => shown(id).label;
};

/**
 * Returns a billing pool's label, its ID for an undeclared pool or if the labels fail to load, or
 * `None` while they load.
 */
export const usePoolLabel = () => {
  const { data, isPending } = useQuery(capabilitiesQuery());
  return (id: BillingPool): Option.Option<string> =>
    isPending ? Option.none() : Option.some(declaredPool(data?.pools ?? [], id).label);
};

/** Returns the streams that loops can listen to, in registration order, or none until they load. */
export const useStreams = (): ReadonlyArray<StreamView> =>
  useQuery(capabilitiesQuery()).data?.streams ?? [];

/** Returns the efforts to suggest, or none until they load. An agent can have any other. */
export const useSuggestedEfforts = (): ReadonlyArray<string> =>
  useQuery(capabilitiesQuery()).data?.efforts ?? [];

/** Returns the stream named `name` among `streams`, or `undefined` for one they don't list. */
export const streamNamed = (
  streams: ReadonlyArray<StreamView>,
  name: string | undefined,
): StreamView | undefined => streams.find((stream) => stream.name === name);

/**
 * Whether the items of the stream named `name` have labels, so that a loop on it can declare `labels`.
 * `false` for a stream that `streams` doesn't list, such as one of a removed plugin.
 */
export const changesLabels = (streams: ReadonlyArray<StreamView>, name: string): boolean =>
  streamNamed(streams, name)?.labels === true;

/** Returns the stream named `name`, or `undefined` until the streams load or for an unlisted one. */
export const useStream = (name: string | undefined): StreamView | undefined =>
  streamNamed(useStreams(), name);
