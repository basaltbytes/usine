import { Effect } from "effect";
import { freePort as freeLoopbackPort } from "../../../../tooling/test/port.mts";
import { Port } from "../../src/cli.ts";

/** The shared test port helper, with the server's port type. */
export const freePort = freeLoopbackPort.pipe(Effect.map((port) => Port.make(port)));
