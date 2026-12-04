import { useSuspenseQuery } from "@tanstack/react-query";
import { configurationQuery } from "~/lib/configuration/queries";

/** Returns the configuration and its project `id`, which is `undefined` for an unknown ID. */
export const useConfiguredProject = (id: string) => {
  const { data: configuration } = useSuspenseQuery(configurationQuery());
  return { configuration, project: configuration.projects.find((project) => project.id === id) };
};
