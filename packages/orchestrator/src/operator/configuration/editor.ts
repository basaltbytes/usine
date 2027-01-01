import {
  AccessDenied,
  type GitHubUserId,
  InstanceScope,
  RoleBinding,
  permits,
  requirePermission,
} from "@usine/core/access";
import {
  brainForm,
  brainFormPath,
  keepStoredOptions,
  storedBrains,
} from "@usine/config/brain-form";
import { ConfigFileError, InstancePath } from "@usine/config/file";
import {
  changePermission,
  entityChangePermission,
  entityPermission,
  loopScope,
} from "../access.ts";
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
import type {
  LoopDraft,
  LoopCheck,
  LoopPreviewRequest,
  LoopPreview,
} from "@usine/api/configuration";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityKey,
  ConfigurationEntityKind,
  ConfigurationStore,
  StaleRevision,
  revertConfiguration,
  type ConfigurationRevertBlocked,
  quarantinedStoredLoops,
  storedEntities,
  resolveConfigurationEntityKey,
  qualifyLoopValue,
  projectHistory,
  existingEntities,
  ConfigurationInvalid,
  type ConfigurationRevision,
  type ConfigurationRevisionNumber,
  type ConfigurationStoreError,
} from "@usine/config/configuration";
import {
  formatConfigurationEntity,
  formatQuarantinedLoop,
  formatRevisionEntity,
  parseConfigurationEntity,
} from "@usine/config/folder-codec";
import type { ProjectId } from "@usine/core/project";
import { configurationDraft, entityTemplate } from "./drafts.ts";
import { ConfigParser } from "@usine/config/parser";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { allowed } from "@usine/core/can";
import {
  CurrentInstance,
  type InstanceReloadError,
} from "../../current-instance/current-instance.ts";
import type { ConfigurationWriteProgress } from "@usine/api/configuration";
import {
  type ConfigurationDraft,
  type ConfigurationDraftView,
  ConfigurationEntityRequest,
  ConfigurationEntityView,
  ConfigurationRevisionDetailView,
  ConfigurationRevisionEntry,
  ConfigurationReplacement,
  ConfigurationRevisionPage,
  ConfigurationRevisionQuery,
  ConfigurationWrite,
} from "@usine/api/configuration";
import { ConfigurationNotFound } from "../errors.ts";

/**
 * The member who must keep an instance admin binding, and the reason, such as the account of a
 * personal identity, which is the only member who can sign in; `None` when every admin binding can
 * be removed. The server sets it for each request.
 */
export const KeptAdministrator = Context.Reference<
  Option.Option<{ readonly member: GitHubUserId; readonly reason: string }>
>("@usine/orchestrator/operator/configuration/editor/KeptAdministrator", {
  defaultValue: Option.none,
});

/**
 * Refuses `changes` when they leave the member of `KeptAdministrator` without an instance admin
 * binding in `snapshot`. Changes to other entities pass.
 */
const keepAdministrator = Effect.fn("ConfigurationEditor.keepAdministrator")(function* (
  snapshot: Configuration,
  changes: ReadonlyArray<ConfigurationChange>,
) {
  const kept = yield* KeptAdministrator;
  const changed = changes.filter(({ key }) => key.kind === "binding");
  const [first] = changed;
  if (Option.isNone(kept) || first === undefined) return;
  const { member, reason } = kept.value;
  yield* Effect.annotateCurrentSpan({ memberId: member });
  const bindings = new Map(
    Option.match(snapshot.instance, {
      onNone: () => [],
      onSome: ({ config }) => config.bindings.map((binding) => [binding.name, binding] as const),
    }),
  );
  for (const { key, after } of changed) {
    bindings.delete(key.identifier);
    // A binding that doesn't decode fails validation when the revision commits.
    const binding = Option.flatMap(after, Schema.decodeUnknownOption(RoleBinding));
    if (Option.isSome(binding)) bindings.set(key.identifier, binding.value);
  }
  const admin = [...bindings.values()].some(
    (binding) =>
      binding.member === member && permits(binding.permissions, "admin", InstanceScope.make()),
  );
  if (admin) return;
  yield* Effect.logInfo("Refused a binding change that removes the kept instance admin", {
    memberId: member,
    entity: first.key.key,
  });
  return yield* ConfigurationInvalid.make({
    problems: [
      ConfigFileError.make({
        file: InstancePath.make(first.key.key),
        stage: "schema",
        expression: Option.none(),
        message: reason,
      }),
    ],
  });
});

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

// A quarantined stored loop is an entity that an operator reads and replaces.
const entitiesOf = (configuration: Configuration) =>
  Option.match(configuration.instance, {
    onNone: () => [],
    onSome: storedEntities,
  });

/**
 * Returns form JSON that a client sent for `key` as the configuration stores it in place of
 * `before`, with the options of a brain that the form leaves out.
 */
const storedValue = Effect.fnUntraced(function* (
  key: ConfigurationEntityKey,
  value: Schema.Json,
  before: Option.Option<Schema.Json>,
) {
  if (!Schema.is(Schema.JsonObject)(value)) return qualifyLoopValue(key, value);
  const kept = Option.flatMap(before, (stored) => keepStoredOptions(key.kind, value, stored));
  if (Option.isSome(kept))
    yield* Effect.logInfo("Kept the stored options that form JSON leaves out", {
      entity: key.key,
    });
  return qualifyLoopValue(
    key,
    storedBrains(
      key.kind,
      Option.getOrElse(kept, () => value),
    ),
  );
});

/** Returns the refusal of a write of `form`, the form JSON of a `kind`, with the paths of `form`. */
const formProblems = (
  kind: ConfigurationEntityKind,
  form: Schema.Json,
  { problems }: ConfigurationInvalid,
) => {
  const [first, ...rest] = problems;
  const shown = (problem: ConfigFileError) =>
    problem.details === undefined
      ? problem
      : ConfigFileError.make({
          ...problem,
          // An error's message isn't among its own enumerable properties.
          message: problem.message,
          details: problem.details.map((detail) => ({
            ...detail,
            path: brainFormPath(kind, form, detail.path),
          })),
        });
  return ConfigurationInvalid.make({ problems: [shown(first), ...rest.map(shown)] });
};

/** What an entity's state allows before any member's permission: no state refuses a write. */
const entityStateCan = {
  replaceConfigurationEntity: allowed,
  deleteConfigurationEntity: allowed,
};

/** Returns the quarantined stored loop `key` in `configuration`, or `None`. */
const quarantineOf = (configuration: Configuration, key: ConfigurationEntityKey) =>
  Option.flatMap(configuration.instance, (instance) =>
    Option.fromUndefinedOr(
      quarantinedStoredLoops(instance).find(({ entity }) => entity.key.key === key.key),
    ),
  );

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
     * Lists revisions newest first using the project and entity filters, exclusive `before` cursor,
     * and page limit in `query`. Lists only the revisions whose every change the caller can read,
     * each with the changed entities that the stored configuration still has.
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
     * Reads a draft of the entity identified by `request`, as text or form JSON, without storing
     * it: the draft in both forms and the problems of its schema. Needs the permission that a
     * write of the entity needs.
     */
    readonly draft: (
      request: ConfigurationEntityRequest,
      input: ConfigurationDraft,
    ) => Effect.Effect<ConfigurationDraftView, ConfigurationEditorError>;
    /**
     * Returns the draft that a new entity identified by `request` starts from. A loop runs the
     * first agent of the configuration.
     */
    readonly template: (
      request: ConfigurationEntityRequest,
    ) => Effect.Effect<ConfigurationDraftView, ConfigurationEditorError>;
    /**
     * Reads the stored revision `number` with the text of each changed value. With `project`, it
     * keeps the changes to that project, as the project's history selects them, or every change
     * when none is to it.
     */
    readonly revisionDetail: (
      number: ConfigurationRevisionNumber,
      project: Option.Option<ProjectId>,
    ) => Effect.Effect<ConfigurationRevisionDetailView, ConfigurationEditorError>;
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
        for (const change of found.value.changes) yield* changePermission(change, "read");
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
          for (const change of changes) yield* entityChangePermission(change);
          yield* keepAdministrator(snapshot, changes);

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
      const entityOf = (snapshot: Configuration, key: ConfigurationEntityKey) =>
        Option.fromUndefinedOr(entitiesOf(snapshot).find((entity) => entity.key.key === key.key));
      const findEntity = (snapshot: Configuration, key: ConfigurationEntityKey) =>
        Effect.fromOption(entityOf(snapshot, key), () =>
          ConfigurationNotFound.make({
            message: `Configuration entity ${key.key} was not found.`,
          }),
        );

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
            Effect.provideService(ConfigParser, parser),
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
          if (query.project !== undefined)
            yield* Effect.annotateCurrentSpan({ project: query.project });
          const history = yield* store.list(Option.none());
          const allowed = yield* Effect.filter(history, (revision) =>
            Effect.forEach(revision.changes, (change) => changePermission(change, "read")).pipe(
              Effect.as(true),
              Effect.catchTag("AccessDenied", () => Effect.succeed(false)),
            ),
          );
          const ofProject =
            query.project === undefined
              ? undefined
              : new Map(
                  projectHistory(history, query.project).map(({ number, changes }) => [
                    number,
                    changes,
                  ]),
                );
          const filtered = allowed
            .filter((revision) => {
              if (query.before !== undefined && revision.number >= query.before) return false;
              const changes =
                ofProject === undefined ? revision.changes : (ofProject.get(revision.number) ?? []);
              return query.kind === undefined && query.identifier === undefined
                ? ofProject === undefined || changes.length > 0
                : changes.some(
                    ({ key }) =>
                      (query.kind === undefined || key.kind === query.kind) &&
                      (identifier === undefined || key.identifier === identifier),
                  );
            })
            .sort((a, b) => b.number - a.number);
          const page = filtered.slice(0, query.limit);
          // Not from the running instance, which misses the changes that wait for a restart.
          const existing = existingEntities(history);
          return ConfigurationRevisionPage.make({
            revisions: page.map((entry) =>
              ConfigurationRevisionEntry.make({
                ...entry,
                actor: Option.getOrNull(entry.actor),
                message: Option.getOrNull(entry.message),
                entities: entry.changes.map(({ key }) => key),
                existing: entry.changes.flatMap(({ key }) => {
                  const entity = existing.get(key.key);
                  return entity === undefined
                    ? []
                    : [{ key, project: Option.getOrNull(entity.project) }];
                }),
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
          const quarantine = quarantineOf(snapshot, key);
          if (Option.isSome(quarantine)) {
            yield* Effect.logInfo("Read a quarantined stored loop with its quarantine message", {
              entity: key.key,
              message: quarantine.value.error.message,
            });
            return ConfigurationEntityView.make({
              ...storedEntity,
              text: yield* formatQuarantinedLoop(storedEntity),
              number: snapshot.number,
              quarantine: quarantine.value.error,
              can: entityStateCan,
            });
          }
          const entity = repositoryEditorEntity(snapshot, storedEntity);

          return ConfigurationEntityView.make({
            ...entity,
            value: brainForm(key.kind, entity.value),
            text: yield* formatConfigurationEntity(entity),
            number: snapshot.number,
            can: entityStateCan,
          });
        }),
        draft: Effect.fn("ConfigurationEditor.draft")(function* (request, input) {
          const snapshot = yield* store.read;
          const requestedKey = yield* entityKey(request);
          const key = yield* resolveKey(snapshot, requestedKey);
          yield* Effect.annotateCurrentSpan({ entity: key.key });
          yield* authorizeEntityWrite(key);
          return yield* configurationDraft(
            key,
            input,
            Option.map(entityOf(snapshot, key), ({ value }) => value),
          );
        }),
        template: Effect.fn("ConfigurationEditor.template")(function* (request) {
          const key = yield* entityKey(request);
          yield* Effect.annotateCurrentSpan({ entity: key.key });
          const snapshot = yield* store.read;
          const agent =
            entitiesOf(snapshot)
              .filter((entity) => entity.key.kind === "agent")
              .map((entity) => String(entity.key.identifier))
              .sort()[0] ?? "developer";
          return yield* configurationDraft(
            key,
            entityTemplate(key.kind, key.identifier, agent),
            Option.none(),
          );
        }),
        revisionDetail: Effect.fn("ConfigurationEditor.revisionDetail")(
          function* (number, project) {
            const found = yield* revision(number);
            const ofProject = yield* Option.match(project, {
              onNone: () => Effect.succeed(found.changes),
              onSome: (id) =>
                Effect.map(store.list(Option.none()), (history) => {
                  const changes =
                    projectHistory(history, id).find((entry) => entry.number === number)?.changes ??
                    [];
                  return changes.length === 0 ? found.changes : changes;
                }),
            });
            const text = (value: Option.Option<Schema.Json>, key: ConfigurationEntityKey) =>
              Option.match(value, {
                onNone: () => Effect.succeed(""),
                onSome: (stored) =>
                  formatRevisionEntity(ConfigurationEntity.make({ key, value: stored })),
              });
            const changes = yield* Effect.forEach(ofProject, (change) =>
              Effect.all({
                beforeText: text(change.before, change.key),
                afterText: text(change.after, change.key),
              }).pipe(
                Effect.map(({ beforeText, afterText }) => {
                  const shown = {
                    key: change.key,
                    before: Option.getOrNull(change.before),
                    after: Option.getOrNull(change.after),
                    beforeText,
                    afterText,
                  };
                  return change.position === undefined
                    ? shown
                    : { ...shown, position: change.position };
                }),
              ),
            );
            return ConfigurationRevisionDetailView.make({
              number: found.number,
              actor: Option.getOrNull(found.actor),
              time: found.time,
              message: Option.getOrNull(found.message),
              entities: found.changes.map(({ key }) => key),
              changes,
              // No state of a revision refuses its revert; a revert of an entity that a later
              // revision changed fails with `ConfigurationRevertBlocked`.
              can: { revertConfigurationRevision: allowed },
            });
          },
        ),
        replace: Effect.fn("ConfigurationEditor.replace")(function* (request, input) {
          const snapshot = yield* snapshotFor(input.expected);
          const requestedKey = yield* entityKey(request);
          const key = yield* resolveKey(snapshot, requestedKey);
          yield* Effect.annotateCurrentSpan({ entity: key.key, expectedRevision: input.expected });
          yield* authorizeEntityWrite(key);
          const before = Option.map(entityOf(snapshot, key), ({ value }) => value);
          const parsed =
            input.text !== undefined
              ? yield* parseConfigurationEntity(parser, key, input.text)
              : ConfigurationEntity.make({
                  key,
                  value: yield* storedValue(key, input.value, before),
                });
          const { entity, changes } = yield* repositoryEditorChanges(snapshot, parsed);
          const change = {
            key,
            before,
            after: Option.some(entity.value),
          };
          return yield* save(snapshot, input, [
            ...changes,
            ConfigurationChange.make(
              input.position === undefined ? change : { ...change, position: input.position },
            ),
          ]).pipe(
            Effect.catchTag("ConfigurationInvalid", (invalid) =>
              Effect.fail(
                input.text === undefined ? formProblems(key.kind, input.value, invalid) : invalid,
              ),
            ),
          );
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
          const changes = yield* revertConfiguration(target, history, snapshot).pipe(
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
