import {
  AccessDenied,
  InstanceScope,
  RequestPermissions,
  permits,
  requirePermission,
} from "@usine/core/access";
import { entityPermission, loopScope } from "../access.ts";
import {
  type CallRefusedError,
  type CallTargetNotFoundError,
  findable,
} from "../operations/resolution.ts";
import {
  authorizeEntityWrite,
  type ConfigurationOperation,
  type ConfigurationRequest,
  type ConfigurationResolution,
  loopCheckTarget,
  resolveConfigurationRequest,
} from "./declarations.ts";
import { repositoryEditorEntity, repositoryEditorChanges } from "./repositories.ts";
import { requestActor } from "@usine/core/operator";
import { configurationLoopOperations } from "./loops/operations.ts";
import type { LoopDraft, LoopCheck, LoopPreviewRequest, LoopPreview } from "./loops/model.ts";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationEntityKind,
  ConfigurationStore,
  StaleRevision,
  revertConfiguration,
  type ConfigurationRevertBlocked,
  configurationEntities,
  resolveConfigurationEntityKey,
  qualifyLoopValue,
  type ConfigurationInvalid,
  type ConfigurationRevision,
  type ConfigurationRevisionNumber,
  type ConfigurationStoreError,
} from "@usine/config/configuration";
import { formatConfigurationEntity, parseConfigurationEntity } from "@usine/config/folder-codec";
import { ConfigParser } from "@usine/config/parser";
import { Lanes } from "@usine/config/project";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { ProjectId } from "@usine/core/project";
import { Context, Effect, Equal, Layer, Option, Schema } from "effect";
import {
  CurrentInstance,
  type InstanceReloadError,
} from "../../current-instance/current-instance.ts";
import type { ConfigurationWriteProgress } from "../../current-instance/steps.ts";
import {
  ConfigurationEntityRequest,
  ConfigurationEntityView,
  ConfigurationNotFound,
  ConfigurationReplacement,
  ConfigurationRevisionPage,
  ConfigurationRevisionQuery,
  ConfigurationRevisionSummary,
  ConfigurationWrite,
  type ProjectLanesWrite,
} from "./model.ts";

/** A configuration lookup, validation, revision conflict, persistence, or reload failure. */
export type ConfigurationEditorError =
  | AccessDenied
  | ConfigurationInvalid
  | ConfigurationStoreError
  | StaleRevision
  | ConfigurationNotFound
  | ConfigurationRevertBlocked
  | InstanceReloadError;

const entityKey = (request: ConfigurationEntityRequest) =>
  Schema.decodeUnknownEffect(ConfigurationEntityKey)(request).pipe(
    Effect.mapError(() =>
      ConfigurationNotFound.make({ message: `Unknown configuration kind: ${request.kind}` }),
    ),
  );

const entitiesOf = (configuration: Configuration) =>
  Option.match(configuration.instance, {
    onNone: () => [],
    onSome: configurationEntities,
  });

/**
 * Reads configuration history and validates, previews, and commits operator edits against an
 * expected revision.
 */
export class ConfigurationEditor extends Context.Service<
  ConfigurationEditor,
  {
    /** Reads the number of the stored revision, which a write expects to replace. */
    readonly head: Effect.Effect<ConfigurationRevisionNumber, ConfigurationEditorError>;
    /** Lists the configuration saves that run now, with the step that each runs. */
    readonly writes: Effect.Effect<ReadonlyArray<ConfigurationWriteProgress>>;
    /**
     * Validates the JSON or Markdown in `input` against the current configuration and returns
     * problems without writing.
     */
    readonly checkLoop: (input: LoopDraft) => Effect.Effect<LoopCheck, ConfigurationEditorError>;
    /**
     * Resolves a supervisor turn's call of a configuration write without running it: its target in
     * words, the scope that the write checks its permission on, the permission that a request of it
     * states, and the input as resolved, such as a short loop name qualified with its project.
     * Fails with `CallTargetNotFoundError` when a short loop name is ambiguous or the caller can't
     * read the scope of a loop or project, and with `CallRefusedError` when a supervisor turn can't
     * request the write, such as a role binding write or a revert.
     */
    readonly resolveWrite: <K extends ConfigurationOperation>(
      request: ConfigurationRequest<K>,
    ) => Effect.Effect<ConfigurationResolution<K>, CallTargetNotFoundError | CallRefusedError>;
    /**
     * Evaluates `input` against stored items and optionally renders a prompt. It does not submit
     * runs or change configuration.
     */
    readonly previewLoop: (
      input: LoopPreviewRequest,
    ) => Effect.Effect<LoopPreview, ConfigurationEditorError>;
    /**
     * Lists revisions newest first using the entity filters, exclusive `before` cursor, and page
     * limit in `query`.
     */
    readonly list: (
      query: ConfigurationRevisionQuery,
    ) => Effect.Effect<ConfigurationRevisionPage, ConfigurationEditorError>;
    /**
     * Reads the stored revision identified by `number`; fails with `ConfigurationNotFound` when
     * absent.
     */
    readonly revision: (
      number: ConfigurationRevisionNumber,
    ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>;
    /**
     * Reads the entity identified by `request` as form JSON and editable text at the current
     * revision; fails when absent.
     */
    readonly entity: (
      request: ConfigurationEntityRequest,
    ) => Effect.Effect<ConfigurationEntityView, ConfigurationEditorError>;
    /**
     * Creates or replaces the entity identified by `request` with `input`, validates the resulting
     * configuration, and commits against `input.expected`. Worker preparation failures leave the
     * running instance unchanged.
     */
    readonly replace: (
      request: ConfigurationEntityRequest,
      input: ConfigurationReplacement,
    ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>;
    /**
     * Replaces the lanes of `project` and declares each label of `input.labels` that the
     * configuration doesn't declare, in one revision against `input.expected`. Declaring a label
     * needs `admin`.
     */
    readonly replaceLanes: (
      project: ProjectId,
      input: ProjectLanesWrite,
    ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>;
    /**
     * Removes the entity identified by `request` and validates references before committing
     * against `input.expected`.
     */
    readonly remove: (
      request: ConfigurationEntityRequest,
      input: ConfigurationWrite,
    ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>;
    /**
     * Reverses revision `number` while preserving unrelated changes, then commits against
     * `input.expected`. Refuses if later revisions changed the same entities.
     */
    readonly revert: (
      number: ConfigurationRevisionNumber,
      input: ConfigurationWrite,
    ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>;
  }
>()("@usine/orchestrator/operator/configuration/editor/ConfigurationEditor") {
  /**
   * Provides revision reads and validated edits using the configuration store, parser, and current
   * instance.
   */
  static readonly layer = Layer.effect(
    ConfigurationEditor,
    Effect.gen(function* () {
      const store = yield* ConfigurationStore;
      const parser = yield* ConfigParser;
      const current = yield* CurrentInstance;
      const loops = yield* configurationLoopOperations;

      const revision = Effect.fn("ConfigurationEditor.revision")(function* (
        number: ConfigurationRevisionNumber,
      ) {
        yield* Effect.annotateCurrentSpan({ revision: number });
        const found = yield* store.revision(number);
        if (Option.isNone(found))
          return yield* ConfigurationNotFound.make({
            message: `Configuration revision ${number} was not found.`,
          });
        for (const { key } of found.value.changes) yield* entityPermission(key, "read");
        return found.value;
      });
      const snapshotFor = (expected: ConfigurationRevisionNumber) =>
        store.read.pipe(
          Effect.filterOrFail(
            (snapshot) => snapshot.number === expected,
            (snapshot) => StaleRevision.make({ expected, actual: snapshot.number }),
          ),
        );
      const save = (
        snapshot: Configuration,
        input: Pick<ConfigurationWrite, "expected" | "message" | "save">,
        changes: ReadonlyArray<ConfigurationChange>,
      ) =>
        Effect.gen(function* () {
          const grants = yield* RequestPermissions;
          for (const change of changes) {
            yield* authorizeEntityWrite(change.key);
            if (change.key.kind !== "project" || permits(grants, "admin", InstanceScope.make()))
              continue;
            // A maintainer edits lanes; project membership and identity require an admin.
            const withoutLanes = (value: Option.Option<Schema.Json>) =>
              Option.flatMap(value, Schema.decodeUnknownOption(Schema.JsonObject)).pipe(
                Option.map(({ lanes: _lanes, ...fields }) => fields),
              );
            if (
              Option.isNone(change.before) ||
              Option.isNone(change.after) ||
              !Equal.equals(withoutLanes(change.before), withoutLanes(change.after))
            )
              return yield* AccessDenied.make({ permission: "admin" });
          }

          return yield* current.commit({
            expected: input.expected,
            changes,
            actor: yield* requestActor(snapshot.actor),
            message: Option.fromUndefinedOr(input.message),
            save: Option.fromUndefinedOr(input.save),
          });
        });
      const resolveKey = (snapshot: Configuration, key: ConfigurationEntityKey) =>
        Effect.fromOption(resolveConfigurationEntityKey(entitiesOf(snapshot), key), () =>
          ConfigurationNotFound.make({
            message: `Loop ${key.identifier} is ambiguous. Use project/loop.`,
          }),
        );
      const findEntity = (snapshot: Configuration, key: ConfigurationEntityKey) => {
        const found = entitiesOf(snapshot).find((entity) => entity.key.key === key.key);
        return found === undefined
          ? Effect.fail(
              ConfigurationNotFound.make({
                message: `Configuration entity ${key.key} was not found.`,
              }),
            )
          : Effect.succeed(found);
      };

      return ConfigurationEditor.of({
        head: Effect.map(store.read, ({ number }) => number),
        writes: current.writes,
        checkLoop: (input) => {
          const { permission, scope } = loopCheckTarget(input.name);
          return requirePermission(permission, scope).pipe(Effect.andThen(loops.checkLoop(input)));
        },
        resolveWrite: Effect.fn("ConfigurationEditor.resolveWrite")(function* <
          K extends ConfigurationOperation,
        >(request: ConfigurationRequest<K>) {
          yield* Effect.annotateCurrentSpan({ operation: request.operation });
          const snapshot = yield* findable("configuration", store.read);
          return yield* resolveConfigurationRequest(entitiesOf(snapshot), request).pipe(
            Effect.tapError((error) =>
              error._tag === "CallRefusedError"
                ? Effect.logInfo("Supervisor call refused", {
                    operation: request.operation,
                    reason: error.message,
                  })
                : Effect.void,
            ),
          );
        }),
        previewLoop: (input) =>
          requirePermission("read", loopScope(input.name)).pipe(
            Effect.andThen(loops.previewLoop(input)),
          ),
        revision,
        list: Effect.fn("ConfigurationEditor.list")(function* (query) {
          if (query.kind !== undefined)
            yield* Schema.decodeUnknownEffect(ConfigurationEntityKind)(query.kind).pipe(
              Effect.mapError(() =>
                ConfigurationNotFound.make({
                  message: `Unknown configuration kind: ${query.kind}`,
                }),
              ),
            );
          let identifier = query.identifier;
          if (query.kind === "loop" && query.identifier !== undefined) {
            const snapshot = yield* store.read;
            const requestedKey = yield* entityKey(
              ConfigurationEntityRequest.make({ kind: "loop", identifier: query.identifier }),
            );
            const key = yield* resolveKey(snapshot, requestedKey);
            identifier = key.identifier;
          }
          const history = yield* store.list(Option.none());
          const allowed = yield* Effect.filter(history, (revision) =>
            Effect.forEach(revision.changes, ({ key }) => entityPermission(key, "read")).pipe(
              Effect.as(true),
              Effect.catchTag("AccessDenied", () => Effect.succeed(false)),
            ),
          );
          const filtered = allowed
            .filter(
              ({ number, changes }) =>
                (query.before === undefined || number < query.before) &&
                ((query.kind === undefined && query.identifier === undefined) ||
                  changes.some(
                    ({ key }) =>
                      (query.kind === undefined || key.kind === query.kind) &&
                      (identifier === undefined || key.identifier === identifier),
                  )),
            )
            .sort((a, b) => b.number - a.number);
          const page = filtered.slice(0, query.limit);
          return ConfigurationRevisionPage.make({
            revisions: page.map((entry) =>
              ConfigurationRevisionSummary.make({
                ...entry,
                actor: Option.getOrNull(entry.actor),
                message: Option.getOrNull(entry.message),
                entities: entry.changes.map(({ key }) => key),
              }),
            ),
            nextBefore: filtered.length > query.limit ? (page.at(-1)?.number ?? null) : null,
          });
        }),
        entity: Effect.fn("ConfigurationEditor.entity")(function* (request) {
          const snapshot = yield* store.read;
          const requestedKey = yield* entityKey(request);
          const key = yield* resolveKey(snapshot, requestedKey);
          yield* Effect.annotateCurrentSpan({ entity: key.key });
          yield* entityPermission(key, "read");
          const storedEntity = yield* findEntity(snapshot, key);
          const entity = repositoryEditorEntity(snapshot, storedEntity);

          return ConfigurationEntityView.make({
            ...entity,
            text: yield* formatConfigurationEntity(entity),
            number: snapshot.number,
          });
        }),
        replace: Effect.fn("ConfigurationEditor.replace")(function* (request, input) {
          const snapshot = yield* snapshotFor(input.expected);
          const requestedKey = yield* entityKey(request);
          const key = yield* resolveKey(snapshot, requestedKey);
          yield* Effect.annotateCurrentSpan({ entity: key.key, expectedRevision: input.expected });
          yield* authorizeEntityWrite(key);
          const parsed =
            input.text !== undefined
              ? yield* parseConfigurationEntity(parser, key, input.text)
              : ConfigurationEntity.make({ key, value: qualifyLoopValue(key, input.value) });
          const { entity, changes } = yield* repositoryEditorChanges(snapshot, parsed);
          const entities = entitiesOf(snapshot);
          const before = entities.find((entry) => entry.key.key === key.key);
          const change = {
            key,
            before: Option.fromUndefinedOr(before?.value),
            after: Option.some(entity.value),
          };
          return yield* save(snapshot, input, [
            ...changes,
            ConfigurationChange.make(
              input.position === undefined ? change : { ...change, position: input.position },
            ),
          ]);
        }),
        replaceLanes: Effect.fn("ConfigurationEditor.replaceLanes")(function* (project, input) {
          const snapshot = yield* snapshotFor(input.expected);
          yield* Effect.annotateCurrentSpan({ project, expectedRevision: input.expected });
          const key = ConfigurationEntityKey.make({
            kind: "project",
            identifier: ConfigurationEntityId.make(project),
          });
          yield* authorizeEntityWrite(key);
          const stored = yield* findEntity(snapshot, key);
          const declared = new Set(
            entitiesOf(snapshot)
              .filter((entity) => entity.key.kind === "label")
              .map((entity) => canonicalLabelName(entity.key.identifier)),
          );
          const labels = new Map<string, GitHubLabelName>();
          for (const label of input.labels)
            if (!declared.has(canonicalLabelName(label)) && !labels.has(canonicalLabelName(label)))
              labels.set(canonicalLabelName(label), label);
          const value = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(stored.value).pipe(
            Effect.orDie,
          );
          const lanes = yield* Schema.encodeEffect(Lanes)(input.lanes).pipe(Effect.orDie);
          const revision = yield* save(snapshot, input, [
            ConfigurationChange.make({
              key,
              before: Option.some(stored.value),
              after: Option.some({ ...value, lanes }),
            }),
            ...[...labels.values()].map((name) =>
              ConfigurationChange.make({
                key: ConfigurationEntityKey.make({
                  kind: "label",
                  identifier: ConfigurationEntityId.make(name),
                }),
                before: Option.none(),
                after: Option.some({ name }),
              }),
            ),
          ]);
          yield* Effect.logInfo("Saved a project's lane map with its missing label declarations", {
            project,
            revision: revision.number,
            lanes: input.lanes.map(({ name }) => name).join(", "),
            declaredLabels: [...labels.values()].join(", "),
            skippedLabels: input.labels.length - labels.size,
          });
          return revision;
        }),
        remove: Effect.fn("ConfigurationEditor.remove")(function* (request, input) {
          const snapshot = yield* snapshotFor(input.expected);
          const requestedKey = yield* entityKey(request);
          const key = yield* resolveKey(snapshot, requestedKey);
          yield* Effect.annotateCurrentSpan({ entity: key.key, expectedRevision: input.expected });
          const entity = yield* findEntity(snapshot, key);
          return yield* save(snapshot, input, [
            ConfigurationChange.make({
              key,
              before: Option.some(entity.value),
              after: Option.none(),
            }),
          ]);
        }),
        revert: Effect.fn("ConfigurationEditor.revert")(function* (number, input) {
          yield* Effect.annotateCurrentSpan({ revision: number, expectedRevision: input.expected });
          const snapshot = yield* snapshotFor(input.expected);
          const target = yield* revision(number);
          const history = yield* store.list(Option.none());
          const changes = yield* revertConfiguration(parser, target, history, snapshot).pipe(
            Effect.tapError((error) =>
              Effect.logInfo("Configuration revert refused", {
                revision: number,
                errorTag: error._tag,
              }),
            ),
          );
          return yield* save(snapshot, input, changes);
        }),
      });
    }),
  );
}
