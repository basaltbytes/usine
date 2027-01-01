import { Migrator, SqlClient } from "effect/sql";
import {
  ConfigurationStore,
  ConfigurationChange,
  ConfigurationEntityKey,
  ConfigurationEntityId,
} from "@usine/config/configuration";
import {
  GitHubUserId,
  RoleBinding,
  type PermissionGrant,
  InstanceScope,
  permits,
} from "@usine/core/access";
import { requestActor, localActor, OperatorLogin } from "@usine/core/operator";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";

import {
  ConfigurationMissing,
  LastAdmin,
  LoginTaken,
  MemberExists,
  NotAMember,
  SetupCompleted,
  StoreFailed,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { AuthStore } from "./store.ts";
import { GitHubUser, Member } from "./model.ts";

/** Whether `error` is a refusal or a logged failure, which `MemberAccess` answers as it is. */
const refusals = Schema.Union([
  StoreFailed,
  ConfigurationMissing,
  LastAdmin,
  LoginTaken,
  MemberExists,
  NotAMember,
  SetupCompleted,
]);
const isRefusal = Schema.is(refusals);

/** Whether `error` is a failure of the store underneath, not a refusal or a logged failure. */
const isUnderlying = <E>(error: E): error is Exclude<E, typeof refusals.Type> => !isRefusal(error);

export class MemberAccess extends Context.Service<
  MemberAccess,
  {
    readonly permissions: (
      member: GitHubUserId,
    ) => Effect.Effect<ReadonlyArray<PermissionGrant>, StoreFailed>;
    /** Removes `member` and its role bindings. Fails with `auth.last_admin` for the last admin. */
    readonly remove: (member: GitHubUserId) => Effect.Effect<void, StoreFailed | LastAdmin>;
    /** Enrolls the first member, with instance admin access. */
    readonly enroll: (
      member: Member,
    ) => Effect.Effect<void, StoreFailed | MemberExists | SetupCompleted | ConfigurationMissing>;
    /**
     * Makes `user`, the account of a personal identity, a member with instance admin access. It
     * enrolls the account if it isn't a member, updates a changed login, and adds an admin binding
     * if it has none. The member and binding that it adds are marked, so that
     * `releasePersonalIdentity` removes them. Another member with the same login, whose account
     * was renamed on GitHub, is renamed `former-<id>` until it signs in again. Returns the member.
     */
    readonly admitPersonalIdentity: (
      user: GitHubUser,
    ) => Effect.Effect<
      Member,
      StoreFailed | MemberExists | SetupCompleted | NotAMember | LoginTaken | ConfigurationMissing
    >;
    /**
     * Removes what `admitPersonalIdentity` added, for an instance that acts as its GitHub App
     * again: the members that it enrolled, with their tokens and role bindings, and the admin
     * bindings that it added to members who already existed.
     */
    readonly releasePersonalIdentity: Effect.Effect<void, StoreFailed>;
  }
>()("@usine/server/auth/access/MemberAccess") {}

/** The name prefix of the admin bindings that a personal identity adds. */
const PERSONAL_BINDING_PREFIX = "personal-identity-";

/** How `grantAdministrators` names each binding and the revision that records them. */
interface AdministratorGrant {
  readonly name: (member: GitHubUserId) => string;
  readonly message: string;
}

const enrollmentGrant: AdministratorGrant = {
  name: (member) => `member-${member}-admin`,
  message: "Granted instance admin access to enrolled members",
};

const personalIdentityGrant: AdministratorGrant = {
  name: (member) => `${PERSONAL_BINDING_PREFIX}${member}-admin`,
  message: "Instance admin for the GitHub account of the personal identity",
};

/** Returns the configuration change that removes `binding`. */
const bindingRemoval = (binding: RoleBinding) =>
  Effect.map(Schema.encodeEffect(RoleBinding)(binding), (before) =>
    ConfigurationChange.make({
      key: ConfigurationEntityKey.make({
        kind: "binding",
        identifier: ConfigurationEntityId.make(binding.name),
      }),
      before: Option.some(before),
      after: Option.none(),
    }),
  );

const grantAdministrators = Effect.fn("MemberAccess.grantAdministrators")(function* (
  members: ReadonlyArray<Member>,
  grant: AdministratorGrant = enrollmentGrant,
) {
  const store = yield* ConfigurationStore;
  const snapshot = yield* store.read;
  if (Option.isNone(snapshot.instance)) return yield* apiError(ConfigurationMissing, {});
  const bindings = snapshot.instance.value.config.bindings;
  const changes = yield* Effect.forEach(
    members.filter(
      (member) =>
        !bindings.some((binding) => binding.member === member.id && binding.role === "admin"),
    ),
    (member) =>
      Effect.gen(function* () {
        const name = grant.name(member.id);
        const binding = RoleBinding.make({
          name,
          member: member.id,
          role: "admin",
          scope: InstanceScope.make(),
        });
        const after = yield* Schema.encodeEffect(RoleBinding)(binding);
        return ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "binding",
            identifier: ConfigurationEntityId.make(name),
          }),
          before: Option.none(),
          after: Option.some(after),
        });
      }),
  );
  if (changes.length === 0) return;
  yield* store.commit({
    expected: snapshot.number,
    actor: Option.some(localActor),
    message: Option.some(grant.message),
    changes,
  });
  yield* Effect.logInfo("Instance admin bindings recorded", {
    members: members.map(({ id }) => id),
  });
});

/** Logs a failure of the role bindings' configuration store, and fails with `usine.store_failed`. */
const unavailable = (operation: string) => (cause: unknown) =>
  Effect.logError("Role binding operation failed", { operation, cause }).pipe(
    Effect.andThen(apiError(StoreFailed, { store: "configuration", operation })),
  );

/** The migration ledger of `memberAccessLayer`. */
export const accessLedger = {
  table: "usine_access_migrations",
  migrations: ["0001_role_bindings"],
} as const;

export const memberAccessLayer = Layer.effect(
  MemberAccess,
  Effect.gen(function* () {
    const configuration = yield* ConfigurationStore;
    const store = yield* AuthStore;
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: accessLedger.table,
      loader: Migrator.fromRecord({
        "0001_role_bindings": Effect.flatMap(store.members, grantAdministrators).pipe(
          Effect.provideService(ConfigurationStore, configuration),
        ),
      } satisfies Record<
        (typeof accessLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.catch(unavailable("migrate role bindings")));
    return MemberAccess.of({
      permissions: Effect.fn("MemberAccess.permissions")(function* (member) {
        yield* Effect.annotateCurrentSpan({ memberId: member });
        const snapshot = yield* configuration.read.pipe(
          Effect.catch(unavailable("read role bindings")),
        );
        return Option.match(snapshot.instance, {
          onNone: () => [],
          onSome: ({ config }) =>
            config.bindings
              .filter((binding) => binding.member === member)
              .flatMap((binding) => binding.permissions),
        });
      }),
      remove: Effect.fn("MemberAccess.remove")((id) =>
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ memberId: id });
          const snapshot = yield* configuration.read;
          const bindings = Option.match(snapshot.instance, {
            onNone: () => [],
            onSome: ({ config }) => config.bindings,
          });
          const members = yield* store.members;
          const admins = members.filter((member) =>
            permits(
              bindings
                .filter((binding) => binding.member === member.id)
                .flatMap((binding) => binding.permissions),
              "admin",
              InstanceScope.make(),
            ),
          );
          if (admins.length === 1 && admins[0]?.id === id) return yield* apiError(LastAdmin, {});
          const changes = yield* Effect.forEach(
            bindings.filter((binding) => binding.member === id),
            bindingRemoval,
          );
          yield* store.remove(id);
          if (changes.length > 0)
            yield* configuration.commit({
              expected: snapshot.number,
              actor: yield* requestActor(Option.some(localActor)),
              message: Option.some("Removed member role bindings"),
              changes,
            });
          yield* Effect.logInfo("Member and role bindings removed", { memberId: id });
        }).pipe(
          sql.withTransaction,
          Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
          Effect.catchIf(isUnderlying, (error) =>
            unavailable("remove member role bindings")(error),
          ),
        ),
      ),
      enroll: Effect.fn("MemberAccess.enroll")((member) =>
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ memberId: member.id });
          yield* store.add(member, true);
          yield* grantAdministrators([member]);
        }).pipe(
          Effect.provideService(ConfigurationStore, configuration),
          sql.withTransaction,
          Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
          Effect.catchIf(isUnderlying, (error) => unavailable("enroll member")(error)),
        ),
      ),
      admitPersonalIdentity: Effect.fn("MemberAccess.admitPersonalIdentity")((user) =>
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ memberId: user.id, login: user.login });
          const members = yield* store.members;
          const stale = members.find(
            ({ id, login }) => id !== user.id && login.toLowerCase() === user.login.toLowerCase(),
          );
          if (stale !== undefined) {
            const placeholder = OperatorLogin.make(`former-${stale.id}`);
            yield* store.rename(GitHubUser.make({ id: stale.id, login: placeholder }));
            yield* Effect.logWarning(
              "Another member had the login of the personal identity's account, whose login moved on GitHub; it keeps a placeholder login until it signs in again",
              { memberId: stale.id, login: user.login, placeholder },
            );
          }
          if (!members.some(({ id }) => id === user.id)) {
            yield* store.add(
              Member.make({
                ...user,
                addedAt: yield* Clock.currentTimeMillis,
                addedBy: localActor,
                personalIdentity: true,
              }),
              false,
            );
            yield* Effect.logInfo("Enrolled the GitHub account of the personal identity", {
              memberId: user.id,
              login: user.login,
            });
          }
          const member = yield* store.rename(user);
          yield* grantAdministrators([member], personalIdentityGrant);
          return member;
        }).pipe(
          Effect.provideService(ConfigurationStore, configuration),
          sql.withTransaction,
          Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
          Effect.catchIf(isUnderlying, (error) =>
            unavailable("admit the personal identity")(error),
          ),
        ),
      ),
      releasePersonalIdentity: Effect.gen(function* () {
        const snapshot = yield* configuration.read;
        const bindings = Option.match(snapshot.instance, {
          onNone: () => [],
          onSome: ({ config }) => config.bindings,
        });
        const enrolled = (yield* store.members).filter(
          ({ personalIdentity }) => personalIdentity === true,
        );
        const added = bindings.filter(
          ({ name, member }) =>
            name.startsWith(PERSONAL_BINDING_PREFIX) || enrolled.some(({ id }) => id === member),
        );
        if (enrolled.length === 0 && added.length === 0) {
          yield* Effect.logDebug("No access that a personal identity added remains");
          return;
        }
        for (const { id } of enrolled) yield* store.release(id);
        const changes = yield* Effect.forEach(added, bindingRemoval);
        if (changes.length > 0)
          yield* configuration.commit({
            expected: snapshot.number,
            actor: Option.some(localActor),
            message: Option.some("Removed the access that the personal identity added"),
            changes,
          });
        yield* Effect.logInfo("Removed the access that the personal identity added", {
          members: enrolled.map(({ id }) => id),
          bindings: added.map(({ name }) => name),
        });
      }).pipe(
        Effect.withSpan("MemberAccess.releasePersonalIdentity"),
        sql.withTransaction,
        Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
        Effect.catchIf(isUnderlying, (error) =>
          unavailable("release the personal identity")(error),
        ),
      ),
    });
  }),
);
