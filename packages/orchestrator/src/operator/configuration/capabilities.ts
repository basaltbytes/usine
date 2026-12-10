import { ConfigurationFormKind } from "@usine/config/folder-codec";
import { WORKER_KINDS } from "@usine/core/worker";

/** The entity kinds that have a form; every other kind is edited as text. */
export const formKinds = ConfigurationFormKind.literals;

/** The worker kinds that a worker's `kind` can name. */
export const workerKinds = WORKER_KINDS;
