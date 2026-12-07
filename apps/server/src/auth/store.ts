import type { PermissionGrant } from "@usine/core/access";
import { Context, type Effect, type Option } from "effect";
import {
  AuthError,
  GitHubUser,
  GitHubUserId,
  InstanceToken,
  Member,
  type OperationCeilingChange,
  TokenHash,
  TokenId,
} from "./model.ts";

export class AuthStore extends Context.Service<
  AuthStore,
  {
    readonly members: Effect.Effect<ReadonlyArray<Member>, AuthError>;
    readonly add: (member: Member, onlyIfEmpty: boolean) => Effect.Effect<void, AuthError>;
    readonly rename: (identity: GitHubUser) => Effect.Effect<Member, AuthError>;
    readonly remove: (id: GitHubUserId) => Effect.Effect<void, AuthError>;
    /** Removes the member `id` and its tokens, even when it is the last member. */
    readonly release: (id: GitHubUserId) => Effect.Effect<void, AuthError>;
    readonly issue: (token: InstanceToken) => Effect.Effect<void, AuthError>;
    readonly authenticate: (
      hash: TokenHash,
      now: number,
    ) => Effect.Effect<
      Option.Option<{ readonly member: Member; readonly token: InstanceToken }>,
      AuthError
    >;
    readonly tokens: (id: GitHubUserId) => Effect.Effect<ReadonlyArray<InstanceToken>, AuthError>;
    /** Replaces a token's scopes and applies `operations`; `Keep` leaves the stored ceiling as it is. */
    readonly setScopes: (
      member: GitHubUserId,
      token: TokenId,
      scopes: ReadonlyArray<PermissionGrant>,
      operations: OperationCeilingChange,
    ) => Effect.Effect<void, AuthError>;
    readonly revoke: (member: GitHubUserId, token: TokenId) => Effect.Effect<void, AuthError>;
  }
>()("@usine/server/auth/store/AuthStore") {}
