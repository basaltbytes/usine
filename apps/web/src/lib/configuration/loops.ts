import type { ConfigurationView } from "@usine/orchestrator/operator";

/**
 * Returns the route params of the page of the loop `name`. A loop named `<project>/<loop>` opens
 * under its project. A loop from a `loops/<loop>.md` file has no project in its name and opens
 * under `fallback`.
 */
export const loopParams = (name: string, fallback: string) => {
  const separator = name.indexOf("/");
  return separator === -1
    ? { project: fallback, loop: name }
    : { project: name.slice(0, separator), loop: name.slice(separator + 1) };
};

/**
 * Returns the name of the loop that the route params `project` and `loop` open: `<project>/<loop>`,
 * or `loop` when the configuration has only a loop of that name without a project.
 */
export const loopFromParams = (
  configuration: Pick<ConfigurationView, "loops" | "quarantinedLoops">,
  project: string,
  loop: string,
): string => {
  const names = [...configuration.loops, ...configuration.quarantinedLoops].map(({ name }) => name);
  const scoped = `${project}/${loop}`;
  return names.includes(scoped) || !names.includes(loop) ? scoped : loop;
};
