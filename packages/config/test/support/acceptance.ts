import { InstanceDirectory } from "@usine/core/instance";

export const acceptanceRoot = InstanceDirectory.make(
  decodeURIComponent(new URL("../fixtures/acceptance", import.meta.url).pathname),
);
