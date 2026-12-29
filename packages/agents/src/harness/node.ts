import { NodeCrypto, NodeFileSystem } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import type { HarnessCatalog } from "./harness.ts";
import type { HarnessRuntime } from "./runtime.ts";
import { catalog } from "./catalog.ts";
import { antigravityAcpServerLive, antigravityRuntime } from "./antigravity/antigravity.ts";
import { claudeSdkLive } from "./claude/sdk.ts";
import { claudeRuntime } from "./claude/claude.ts";
import { codexAppServerLive } from "./codex/app-server.ts";
import { codexRuntime } from "./codex/codex.ts";
import { openCodeRuntime, openCodeServerLive } from "./opencode/opencode.ts";
import { piSdkLive } from "./pi/sdk.ts";
import { piRuntime } from "./pi/pi.ts";
import { Harnesses } from "./registry.ts";

export { admitChild, childAdmissionContext, hostPlacement } from "./launch.ts";

export { Harnesses, HarnessRegistrationError, UnknownHarnessError } from "./registry.ts";
export {
  type ComputerDirectory,
  type HarnessRuntime,
  type ModelHost,
  type ModelPolicy,
  ProbeTarget,
} from "./runtime.ts";

const harnessesFor = (
  source: HarnessCatalog,
  configure: (runtimes: ReadonlyArray<HarnessRuntime>) => ReadonlyArray<HarnessRuntime>,
) =>
  Layer.unwrap(
    Effect.map(
      Effect.all([claudeRuntime, codexRuntime, piRuntime, openCodeRuntime, antigravityRuntime]),
      (runtimes) => Harnesses.layerFrom(source, configure(runtimes)),
    ),
  ).pipe(Layer.provide([NodeCrypto.layer, NodeFileSystem.layer]));

const sdkLive = Layer.mergeAll(
  claudeSdkLive,
  codexAppServerLive,
  piSdkLive,
  openCodeServerLive,
  antigravityAcpServerLive,
);

/** Registers every catalog descriptor with its runtime using supplied SDK services. */
export const harnessesLayer = harnessesFor(catalog, (runtimes) => runtimes);

/** Provides the registered runtimes with the production SDKs. */
export const harnessesLive = harnessesLayer.pipe(Layer.provide(sdkLive));

/** Composes raw built-in adapters before applying admission with the supplied catalog. */
export const harnessesLiveFrom = (
  source: HarnessCatalog,
  configure: (runtimes: ReadonlyArray<HarnessRuntime>) => ReadonlyArray<HarnessRuntime>,
) => harnessesFor(source, configure).pipe(Layer.provide(sdkLive));
