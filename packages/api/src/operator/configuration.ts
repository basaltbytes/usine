import { ModelCatalog } from "@usine/core/agent/model-catalog";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { ProjectId } from "@usine/core/project";
import { Schema } from "effect";
import { HttpApiEndpoint, OpenApi } from "effect/http-api";
import { StaleOn, staleOn } from "../changes.ts";
import { ConfigurationCapabilitiesView } from "../configuration/capabilities.ts";
import {
  ConfigurationChangePart,
  ConfigurationDraftView,
  ConfigurationEntityTextPage,
  ConfigurationRevisionChangePage,
} from "../configuration/entities.ts";
import { ConfigurationWriteProgress } from "../configuration/instance.ts";
import { PluginsView } from "../configuration/plugins.ts";
import { configurationErrors } from "./errors.ts";
import { describeQuery, position } from "./reads.ts";
import { entityParams, revisionParams } from "./requests.ts";

export const configurationHeadRead = HttpApiEndpoint.get(
  "configurationHead",
  "/api/configuration/head",
  {
    error: configurationErrors,
    success: Schema.Struct({ number: ConfigurationRevisionNumber }),
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "Read the current configuration revision")
  .annotate(
    OpenApi.Description,
    "Returns the revision number used to detect stale configuration writes.",
  );

export const configurationWritesRead = HttpApiEndpoint.get(
  "configurationWrites",
  "/api/configuration/writes",
  {
    error: configurationErrors,
    success: Schema.Array(ConfigurationWriteProgress),
  },
)
  .annotate(StaleOn, staleOn({ kind: "configuration" }))
  .annotate(OpenApi.Summary, "List running configuration saves")
  .annotate(
    OpenApi.Description,
    "Returns each configuration save that runs now, by the `save` ID that its client sent with the write and the revision it expects, with the step it runs: `wait` while another configuration change runs, then `read`, `parse`, `restart`, `worker-preflight`, `store`, and `apply`.",
  );

export const configurationCapabilitiesRead = HttpApiEndpoint.get(
  "configurationCapabilities",
  "/api/configuration/capabilities",
  {
    success: ConfigurationCapabilitiesView,
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "List configuration capabilities")
  .annotate(
    OpenApi.Description,
    "Returns supported harnesses, the harnesses that can run the supervisor, the billing pools that the harnesses declare, the entity kinds that have a form, the streams that a loop can listen to with their settings and CEL environment, the worker kinds, and the providers that take an API key.",
  );

export const configurationModelsRead = HttpApiEndpoint.get(
  "configurationModels",
  "/api/configuration/models",
  {
    success: ModelCatalog,
  },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "List the models to suggest")
  .annotate(
    OpenApi.Description,
    "Returns the model catalog of this usine version, by harness: the models to suggest with the options of each, and the options of a model that the catalog doesn't list. A `select` option has the values to suggest, each with a label. Some also have a description, and at most one is marked as the default. The catalog only suggests: an agent can have any other model and effort.",
  );

export const configurationPluginsRead = HttpApiEndpoint.get(
  "configurationPlugins",
  "/api/configuration/plugins",
  {
    success: PluginsView,
  },
)
  .annotate(StaleOn, staleOn({ kind: "configuration" }, { kind: "attention" }))
  .annotate(OpenApi.Summary, "List plugins")
  .annotate(
    OpenApi.Description,
    "Returns each plugin that ships with the server or that the instance declares, in load order: whether it is bundled, its package and version, its contract level and the adapter that serves it, how the server loaded it (`Loaded`, `Refused` with the reason, or `Failed`), whether it runs, and its last preflight. For a plugin whose manifest the server read, returns the manifest: the settings schema, each secret with the variable that the plugin's entry maps it to and whether that variable is set (never its value), the hosts it can reach, its streams with their settings schemas, the host services and factory events it uses with a sentence for each, and its operations with the right that each requires. A member who isn't instance admin gets no plugin.",
  );

export const configurationTemplateRead = HttpApiEndpoint.get(
  "configurationTemplate",
  "/api/configuration/templates/:kind/:identifier",
  { error: configurationErrors, params: entityParams, success: ConfigurationDraftView },
)
  .annotate(StaleOn, "never")
  .annotate(OpenApi.Summary, "Read a new entity's template")
  .annotate(
    OpenApi.Description,
    "Returns the draft that a new entity of the kind starts from, named identifier, as form JSON and text. It stores nothing; create the entity with replaceConfigurationEntity.",
  );

export const configurationEntityTextRead = HttpApiEndpoint.get(
  "configurationEntityText",
  "/api/configuration/entities/:kind/:identifier/text",
  {
    error: configurationErrors,
    params: entityParams,
    query: { offset: position },
    success: ConfigurationEntityTextPage,
  },
)
  .annotate(StaleOn, staleOn({ kind: "configuration" }))
  .annotate(
    OpenApi.Transform,
    describeQuery(
      new Map([
        [
          "offset",
          "The position in the text to start from, as `nextOffset` gives it. Defaults to 0.",
        ],
      ]),
    ),
  )
  .annotate(OpenApi.Summary, "Read a page of a configuration entity's text")
  .annotate(
    OpenApi.Description,
    "Returns a page of the entity's current export-format text, such as an agent's file with its persona or a loop's file with its prompt, and the revision `number` it was read at. A page ends before 20 KB of JSON; pass `nextOffset` as `offset` to read on, until it is null. If `number` changes between two pages, read again from offset 0. `quarantined` is true for a stored loop that fails validation; configuration returns the reason. A loop is named project/loop and a label project/label.",
  );

export const configurationRevisionChangesRead = HttpApiEndpoint.get(
  "configurationRevisionChanges",
  "/api/configuration/revisions/:number/changes",
  {
    error: configurationErrors,
    params: revisionParams,
    query: {
      project: Schema.optionalKey(ProjectId),
      change: position,
      part: Schema.optionalKey(ConfigurationChangePart),
      offset: position,
    },
    success: ConfigurationRevisionChangePage,
  },
)
  .annotate(StaleOn, "never")
  .annotate(
    OpenApi.Transform,
    describeQuery(
      new Map([
        [
          "project",
          "Return only the changes to this project, or every change when none is. Pass the same value for each page.",
        ],
        [
          "change",
          "The position of the change to read, from 0, as `next.change` gives it. Defaults to 0.",
        ],
        [
          "part",
          "The text of the change to start from, as `next.part` gives it. Defaults to `before`.",
        ],
        [
          "offset",
          "The position in that text to start from, as `next.offset` gives it. Defaults to 0.",
        ],
      ]),
    ),
  )
  .annotate(OpenApi.Summary, "Read a page of a configuration revision's changes")
  .annotate(
    OpenApi.Description,
    "Returns one change of the revision: the key of the changed entity and its text `before` and `after` the revision, as the entity's file, or YAML of the stored JSON for a value that today's rules refuse. `before` is null for a created entity and `after` for a removed one. `total` counts the changes. A page ends before 20 KB of JSON and can end inside a long text. Pass `next.change`, `next.part`, and `next.offset` as `change`, `part`, and `offset` to read on, until `next` is null. configurationRevisions returns the author, time, and message.",
  );
