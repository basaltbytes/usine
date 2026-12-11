import type { PermissionGrant } from "@usine/core/access";
import { Context, type Effect, type Option } from "effect";
import type {
  LastAdmin,
  LoginTaken,
  MemberExists,
  NotAMember,
  SetupCompleted,
  StoreFailed,
  TokenNotFound,
} from "@usine/api/errors";
import {
  GitHubUser,
  GitHubUserId,
  InstanceToken,
  Member,
  type OperationCeilingChange,
  type PluginOperationsChange,
  TokenHash,
  TokenId,
} from "./model.ts";

export class AuthStore extends Context.Service<
  AuthStore,
  {
    readonly members: Effect.Effect<ReadonlyArray<Member>, StoreFailed>;
    /**
     * Adds `member`. Fails with `auth.member_exists` when a member has its ID or login, and with
     * `auth.setup_completed` when `onlyIfEmpty` and the store has members.
     */
    readonly add: (
      member: Member,
      onlyIfEmpty: boolean,
    ) => Effect.Effect<void, StoreFailed | MemberExists | SetupCompleted>;
    readonly rename: (
      identity: GitHubUser,
    ) => Effect.Effect<Member, StoreFailed | NotAMember | LoginTaken>;
    /** Removes the member `id` and its tokens. Fails with `auth.last_admin` for the last member. */
    readonly remove: (id: GitHubUserId) => Effect.Effect<void, StoreFailed | LastAdmin>;
    /** Removes the member `id` and its tokens, even when it is the last member. */
    readonly release: (id: GitHubUserId) => Effect.Effect<void, StoreFailed>;
    readonly issue: (token: InstanceToken) => Effect.Effect<void, StoreFailed | NotAMember>;
    readonly authenticate: (
      hash: TokenHash,
      now: number,
    ) => Effect.Effect<
      Option.Option<{ readonly member: Member; readonly token: InstanceToken }>,
      StoreFailed
    >;
    readonly tokens: (id: GitHubUserId) => Effect.Effect<ReadonlyArray<InstanceToken>, StoreFailed>;
    /**
     * Replaces a token's scopes and applies `operations` and `pluginOperations`; `Keep`, the
     * default of `pluginOperations`, leaves the stored ceiling, or the stored list, as it is.
     */
    readonly setScopes: (
      member: GitHubUserId,
      token: TokenId,
      scopes: ReadonlyArray<PermissionGrant>,
      operations: OperationCeilingChange,
      pluginOperations?: PluginOperationsChange,
    ) => Effect.Effect<void, StoreFailed | TokenNotFound>;
    readonly revoke: (member: GitHubUserId, token: TokenId) => Effect.Effect<void, StoreFailed>;
  }
>()("@usine/server/auth/store/AuthStore") {}
