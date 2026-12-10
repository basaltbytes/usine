import { useQuery } from "@tanstack/react-query";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { entityQuery } from "~/features/configuration/queries";

/** Returns whether the member may replace `entity` now, as the entity's read answers; false while it loads. */
export const useCanEditEntity = (entity: ConfigurationEntityKey) =>
  useQuery({
    ...entityQuery(entity),
    select: ({ can }) => can.replaceConfigurationEntity.allowed,
  }).data === true;
