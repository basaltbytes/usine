import { AttemptId } from "@usine/core/attempt";
import { safeSegment } from "@usine/core/repository";
import { ModelProviderId } from "@usine/core/agent/provider";
import { CloudflareImageName, CloudflareInstanceType, type WorkerName } from "@usine/core/worker";
import { type Brand, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { ProcessId, SandboxName, SandboxOwner } from "./names.ts";

export {
  ACCESS_CLIENT_ID_HEADER,
  ACCESS_CLIENT_SECRET_HEADER,
  attachPath,
  execPath,
  ProcessId,
  SandboxName,
  SandboxOwner,
} from "./names.ts";

/** The version of the sandbox API and the exec stream, reported by `/v1/health`. */
export const SANDBOX_PROTOCOL = 1;

/**
 * Returns the owner of the sandboxes that `instance` runs for `worker`. Throws if `instance` isn't
 * in kebab case.
 */
export const sandboxOwner = (instance: string, worker: WorkerName): SandboxOwner =>
  SandboxOwner.make(`${instance}.${worker}`);

/** Returns the name of the sandbox that runs `attempt` for `owner`. */
export const sandboxName = (owner: SandboxOwner, attempt: AttemptId): SandboxName =>
  SandboxName.make(`${owner}.${safeSegment(attempt)}`);

/** An API key that the provider's outbound handler sends in place of the sandbox's placeholder. */
export class ApiKeyCredential extends Schema.TaggedClass<
  ApiKeyCredential,
  Brand.Brand<"@usine/cloudflare/api/api/ApiKeyCredential">
>()("ApiKey", {
  key: Schema.Redacted(Schema.NonEmptyString),
}) {}

/**
 * How a provider's outbound handler authenticates the sandbox's requests. Only API keys exist;
 * a brokered login (#549) would be another member.
 */
export const ProviderCredential = Schema.Union([ApiKeyCredential]);
export type ProviderCredential = typeof ProviderCredential.Type;

/**
 * A provider and the credential its outbound handler uses to authenticate sandbox requests. The
 * Worker serves the providers of its catalog and leaves out the grants of others.
 */
export class ProviderGrant extends Schema.Class<
  ProviderGrant,
  Brand.Brand<"@usine/cloudflare/api/api/ProviderGrant">
>("@usine/cloudflare/ProviderGrant")({
  provider: ModelProviderId,
  credential: ProviderCredential,
}) {}

const uniqueProviders = Schema.makeFilter<ReadonlyArray<ProviderGrant>>(
  (grants) => new Set(grants.map(({ provider }) => provider)).size === grants.length,
  { message: "Expected each provider once" },
);

/**
 * The secrets that a sandbox's outbound handlers hold. The container never receives them. A host
 * without a credential is refused, so replacing the credentials with none revokes them.
 */
export class SandboxCredentials extends Schema.Class<
  SandboxCredentials,
  Brand.Brand<"@usine/cloudflare/api/api/SandboxCredentials">
>("@usine/cloudflare/SandboxCredentials")({
  /**
   * When usine issued these credentials, later than any credentials it issued before. The sandbox
   * refuses credentials issued before the ones it holds, so a delayed request can't restore
   * credentials that a later request replaced or revoked.
   */
  issuedAt: Schema.DateTimeUtc,
  /** The Attempt's installation token, added to requests for `github.com` and `api.github.com`. */
  github: Schema.NonEmptyString.pipe(Schema.Redacted, Schema.OptionFromOptionalKey),
  providers: Schema.Array(ProviderGrant).check(uniqueProviders),
}) {}

/** A request to create the sandbox for one Attempt, or to return it if it already runs that Attempt. */
export class CreateSandbox extends Schema.Class<
  CreateSandbox,
  Brand.Brand<"@usine/cloudflare/api/api/CreateSandbox">
>("@usine/cloudflare/CreateSandbox")({
  owner: SandboxOwner,
  attempt: AttemptId,
  image: CloudflareImageName,
  instanceType: CloudflareInstanceType,
  credentials: SandboxCredentials,
}) {}

/** A sandbox's identity, container configuration, and current lifecycle flags. */
export class SandboxSummary extends Schema.Class<
  SandboxSummary,
  Brand.Brand<"@usine/cloudflare/api/api/SandboxSummary">
>("@usine/cloudflare/SandboxSummary")({
  name: SandboxName,
  owner: SandboxOwner,
  attempt: AttemptId,
  image: CloudflareImageName,
  instanceType: CloudflareInstanceType,
  createdAt: Schema.DateTimeUtc,
  /** Whether the container runs. A container that stopped lost its disk. */
  running: Schema.Boolean,
  /**
   * Whether usine holds the sandbox: the keepalive alarm keeps its container running past the
   * lease, until usine reconciles or destroys it, because it keeps a checkout.
   */
  held: Schema.Boolean,
  /**
   * Whether the platform sent the container SIGTERM. It stops the container within 15 minutes, and
   * a container that starts again has an empty disk.
   */
  draining: Schema.Boolean,
}) {}

/** The sandboxes of one owner whose current state the registry could read. */
export class SandboxList extends Schema.Class<
  SandboxList,
  Brand.Brand<"@usine/cloudflare/api/api/SandboxList">
>("@usine/cloudflare/SandboxList")({
  sandboxes: Schema.Array(SandboxSummary),
}) {}

/** The deployed worker's sandbox protocol version and available image names. */
export class HealthReport extends Schema.Class<
  HealthReport,
  Brand.Brand<"@usine/cloudflare/api/api/HealthReport">
>("@usine/cloudflare/HealthReport")({
  protocol: Schema.Literal(SANDBOX_PROTOCOL),
  /** The names in the Worker's `containers[].images`. */
  images: Schema.Array(CloudflareImageName),
}) {}

/** The response to a stop: the number of commands that were still running. */
export class Stopped extends Schema.Class<
  Stopped,
  Brand.Brand<"@usine/cloudflare/api/api/Stopped">
>("@usine/cloudflare/Stopped")({
  stopped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** The response to a destroy. `destroyed` is whether the sandbox existed. */
export class Destroyed extends Schema.Class<
  Destroyed,
  Brand.Brand<"@usine/cloudflare/api/api/Destroyed">
>("@usine/cloudflare/Destroyed")({
  destroyed: Schema.Boolean,
}) {}

/** A command with a recorded process ID but no readable exit code in its process files. */
export class ProcessRunning extends Schema.TaggedClass<
  ProcessRunning,
  Brand.Brand<"@usine/cloudflare/api/api/ProcessRunning">
>()("Running", {}) {}

/** A command whose process files contain its exit code. */
export class ProcessExited extends Schema.TaggedClass<
  ProcessExited,
  Brand.Brand<"@usine/cloudflare/api/api/ProcessExited">
>()("Exited", {
  exitCode: Schema.Int,
}) {}

/** A command's running or exited state, determined from its process files. */
export const ProcessState = Schema.Union([ProcessRunning, ProcessExited]);
export type ProcessState = typeof ProcessState.Type;

/** A command's state and output size, read from its process files. */
export class ProcessStatus extends Schema.Class<
  ProcessStatus,
  Brand.Brand<"@usine/cloudflare/api/api/ProcessStatus">
>("@usine/cloudflare/ProcessStatus")({
  process: ProcessId,
  /** The command's process ID in the container. */
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: ProcessState,
  stdoutBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stderrBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/** The requested sandbox has no stored record. The API returns HTTP 404. */
export class SandboxNotFound extends Schema.TaggedError<
  SandboxNotFound,
  Brand.Brand<"@usine/cloudflare/api/api/SandboxNotFound">
>()("SandboxNotFound", { sandbox: SandboxName }, { httpApiStatus: 404 }) {}

/** The sandbox exists for another owner or Attempt. */
export class SandboxConflict extends Schema.TaggedError<
  SandboxConflict,
  Brand.Brand<"@usine/cloudflare/api/api/SandboxConflict">
>()(
  "SandboxConflict",
  { sandbox: SandboxName, owner: SandboxOwner, attempt: AttemptId },
  { httpApiStatus: 409 },
) {}

/** The sandbox holds credentials issued at `current`, after the request's, which it refused. */
export class StaleCredentials extends Schema.TaggedError<
  StaleCredentials,
  Brand.Brand<"@usine/cloudflare/api/api/StaleCredentials">
>()(
  "StaleCredentials",
  { sandbox: SandboxName, issuedAt: Schema.DateTimeUtc, current: Schema.DateTimeUtc },
  { httpApiStatus: 409 },
) {}

/** The Worker's `containers[].images` has no image with this name. */
export class ImageNotFound extends Schema.TaggedError<
  ImageNotFound,
  Brand.Brand<"@usine/cloudflare/api/api/ImageNotFound">
>()(
  "ImageNotFound",
  { image: CloudflareImageName, images: Schema.Array(Schema.String) },
  { httpApiStatus: 422 },
) {}

/** The requested command has no readable process ID in the sandbox. The API returns HTTP 404. */
export class ProcessNotFound extends Schema.TaggedError<
  ProcessNotFound,
  Brand.Brand<"@usine/cloudflare/api/api/ProcessNotFound">
>()("ProcessNotFound", { sandbox: SandboxName, process: ProcessId }, { httpApiStatus: 404 }) {}

/** The container didn't start, stopped, or failed a command. `message` comes from the runtime. */
export class ContainerUnavailable extends Schema.TaggedError<
  ContainerUnavailable,
  Brand.Brand<"@usine/cloudflare/api/api/ContainerUnavailable">
>()(
  "ContainerUnavailable",
  { sandbox: SandboxName, message: Schema.String },
  { httpApiStatus: 503 },
) {}

const sandbox = { name: SandboxName };

/** `GET /v1/health`, served by any sandbox Durable Object. */
export const healthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("health", "/v1/health", { success: HealthReport }),
);

/** `GET /v1/sandboxes`, served by the registry Durable Object. */
export const registryGroup = HttpApiGroup.make("registry").add(
  HttpApiEndpoint.get("list", "/v1/sandboxes", {
    query: { owner: SandboxOwner },
    success: SandboxList,
  }),
);

const SandboxNotFoundJson = SandboxNotFound.pipe(Schema.encodeKeys({ sandbox: "name" }));
const SandboxConflictJson = SandboxConflict.pipe(Schema.encodeKeys({ sandbox: "name" }));
const StaleCredentialsJson = StaleCredentials.pipe(Schema.encodeKeys({ sandbox: "name" }));
const ProcessNotFoundJson = ProcessNotFound.pipe(Schema.encodeKeys({ sandbox: "name" }));
const ContainerUnavailableJson = ContainerUnavailable.pipe(Schema.encodeKeys({ sandbox: "name" }));

/** The routes of one sandbox, served by its Durable Object. */
export const sandboxGroup = HttpApiGroup.make("sandbox")
  .add(
    HttpApiEndpoint.put("create", "/v1/sandboxes/:name", {
      params: sandbox,
      payload: CreateSandbox,
      success: SandboxSummary,
      error: [SandboxConflictJson, StaleCredentialsJson, ImageNotFound, ContainerUnavailableJson],
    }),
    HttpApiEndpoint.get("get", "/v1/sandboxes/:name", {
      params: sandbox,
      success: SandboxSummary,
      error: SandboxNotFoundJson,
    }),
    HttpApiEndpoint.put("credentials", "/v1/sandboxes/:name/credentials", {
      params: sandbox,
      payload: SandboxCredentials,
      success: SandboxSummary,
      error: [SandboxNotFoundJson, StaleCredentialsJson, ContainerUnavailableJson],
    }),
    HttpApiEndpoint.post("hold", "/v1/sandboxes/:name/hold", {
      params: sandbox,
      success: SandboxSummary,
      error: [SandboxNotFoundJson, ContainerUnavailableJson],
    }),
    HttpApiEndpoint.post("stop", "/v1/sandboxes/:name/stop", {
      params: sandbox,
      success: Stopped,
      error: [SandboxNotFoundJson, ContainerUnavailableJson],
    }),
    HttpApiEndpoint.delete("destroy", "/v1/sandboxes/:name", {
      params: sandbox,
      success: Destroyed,
      error: ContainerUnavailableJson,
    }),
    HttpApiEndpoint.get("process", "/v1/sandboxes/:name/processes/:process", {
      params: { ...sandbox, process: ProcessId },
      success: ProcessStatus,
      error: [SandboxNotFoundJson, ProcessNotFoundJson, ContainerUnavailableJson],
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" });

/**
 * The JSON API of the Worker that usine ships (`@usine/cloudflare/worker`). Every request carries
 * the Access service token headers. Commands run through the exec stream at `execPath`, not
 * through this API.
 */
export const SandboxApi = HttpApi.make("SandboxApi").add(healthGroup, registryGroup, sandboxGroup);
