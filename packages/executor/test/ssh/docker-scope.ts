import type { ContainerScope } from "../../src/remote/temporary-directory.ts";
import { CONTAINER_STORE } from "./fake-containers.ts";
import { INSTANCE, INSTANCE_ID } from "./support.ts";

/** The scope of the containers that the tests' executor starts with Docker. */
export const DOCKER_SCOPE: ContainerScope = {
  instance: INSTANCE,
  instanceId: INSTANCE_ID,
  runtime: "docker",
  store: CONTAINER_STORE,
};
