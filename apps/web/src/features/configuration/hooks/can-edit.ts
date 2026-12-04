import type { ConfigurationEntityKey } from "@usine/config/configuration";
import { useCan } from "~/lib/permissions";

/**
 * Returns whether the member can change `entity`: a maintainer of its project for a project or a
 * loop, an instance admin for any other entity.
 */
export const useCanEditEntity = (entity: ConfigurationEntityKey) =>
  useCan(
    entity.kind === "loop" || entity.kind === "project" ? "maintain" : "admin",
    entity.kind === "project"
      ? entity.identifier
      : entity.kind === "loop"
        ? entity.identifier.split("/")[0]
        : undefined,
  );
