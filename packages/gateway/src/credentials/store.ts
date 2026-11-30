import {
  anthropic,
  CredentialUpstream,
  GatewaySlot,
  type ModelProvider,
  type ModelProviderCatalog,
  ModelProviderId,
  openai,
  type SubscriptionLogin,
} from "@usine/core/agent/provider";
import {
  Context,
  Crypto,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schema,
  Semaphore,
} from "effect";
import { ChatGptLogins, CHATGPT_TOKEN_URL } from "../chatgpt/logins.ts";
import { readAuthFile, tokensFromAuthFile } from "../chatgpt/auth-file.ts";
import {
  AnthropicSubscriptionToken,
  ApiKey,
  CHATGPT_UPSTREAM,
  ChatGptLogin,
  credentialKind,
  HostFilePath,
  LlmProvider,
  type LlmProviders,
} from "../llm/llm.ts";
import { GatewaySettings, SettingsInForce, type UpstreamOverrides } from "../settings.ts";
import {
  type LoginSecret,
  ProviderCredentialError,
  type ProviderCredential,
  type ProviderConnection,
  providerEntry,
  UnservedProvider,
} from "./model.ts";

const Secret = Schema.Redacted(Schema.NonEmptyString);

/**
 * A credential in the format of gateways up to 0.3.0, which they read: a subscription login, or the
 * API key of a built-in provider.
 */
const Stored = Schema.Union([
  Schema.TaggedStruct("AnthropicProvider", {
    upstream: CredentialUpstream,
    credential: Schema.Union([
      Schema.TaggedStruct("AnthropicApiKey", { key: Secret }),
      AnthropicSubscriptionToken,
    ]),
  }),
  Schema.TaggedStruct("OpenAiProvider", {
    upstream: CredentialUpstream,
    credential: Schema.Union([Schema.TaggedStruct("OpenAiApiKey", { key: Secret }), ChatGptLogin]),
  }),
]);
type Stored = typeof Stored.Type;

/** The built-in provider whose static key each kind of stored credential holds. */
const PROVIDER_OF_STORED = {
  AnthropicProvider: anthropic,
  OpenAiProvider: openai,
} as const satisfies Record<Stored["_tag"], ModelProvider>;

/** Returns the provider of `catalog` whose slot is `slot`. */
const providerInSlot = (catalog: ModelProviderCatalog, slot: string) =>
  Option.filter(catalog.find(slot), (provider) => provider.slot === slot);

/** Returns the provider of `catalog` in `slot` if it accepts a static key. */
const keyedProvider = (catalog: ModelProviderCatalog, slot: string) =>
  Option.filter(providerInSlot(catalog, slot), (provider) => provider.accepts("api-key"));

/** Returns whether `provider` is the built-in provider `builtIn` in its built-in slot. */
const isBuiltIn = (provider: ModelProvider, builtIn: ModelProvider) =>
  provider.id === builtIn.id && provider.slot === builtIn.slot;

/**
 * Returns the provider of `catalog` that signs in with `login`. A Claude token goes to its
 * provider's upstream, so only the built-in Anthropic provider holds one; a ChatGPT login goes to
 * the backend stored with it, whichever provider signs in with it.
 */
const signingIn = (
  catalog: ModelProviderCatalog,
  login: SubscriptionLogin,
): Option.Option<ModelProvider> =>
  login === "claude"
    ? Option.filter(catalog.signingIn(login), (provider) => provider.id === anthropic.id)
    : catalog.signingIn(login);

/**
 * Returns the provider of `catalog` that holds `stored`: for a static key, the built-in provider
 * of its kind if it's in its built-in slot and accepts a static key; for a login, the provider that
 * signs in with it. The writer stores a credential under this provider's slot, and the reader
 * ignores a credential under another slot or without this provider.
 */
const ownerOf = (catalog: ModelProviderCatalog, stored: Stored): Option.Option<ModelProvider> => {
  switch (stored.credential._tag) {
    case "AnthropicApiKey":
    case "OpenAiApiKey": {
      const builtIn = PROVIDER_OF_STORED[stored._tag];
      return Option.filter(keyedProvider(catalog, builtIn.slot), (provider) =>
        isBuiltIn(provider, builtIn),
      );
    }
    case "AnthropicSubscriptionToken":
      return signingIn(catalog, "claude");
    case "ChatGptLogin":
      return signingIn(catalog, "chatgpt");
  }
};

/**
 * Returns the entry of `provider`'s static key in the format of gateways up to 0.3.0, which has one
 * for the built-in providers in their built-in slots only.
 */
const storedKey = (
  provider: ModelProvider,
  key: Redacted.Redacted<string>,
): Option.Option<Stored> =>
  isBuiltIn(provider, anthropic)
    ? Option.some({
        _tag: "AnthropicProvider",
        upstream: anthropic.protocols[0].upstream,
        credential: { _tag: "AnthropicApiKey", key },
      })
    : isBuiltIn(provider, openai)
      ? Option.some({
          _tag: "OpenAiProvider",
          upstream: openai.protocols[0].upstream,
          credential: { _tag: "OpenAiApiKey", key },
        })
      : Option.none();

/** A static key in `staticKeys`, with the ID of the provider that it was connected for. */
const StaticKeyEntry = Schema.Struct({ provider: ModelProviderId, key: Secret });
type StaticKeyEntry = typeof StaticKeyEntry.Type;

/**
 * `provider-credentials.json`: by slot, a credential that the format of gateways up to 0.3.0
 * stores, or `None` for a slot disconnected from the environment's credential; and in
 * `staticKeys`, the static key of each other slot, with its provider's ID, or alone as the first
 * gateway with `staticKeys` wrote it. `staticKeys` isn't a slot, so gateways up to 0.3.0 ignore it.
 */
const SnapshotJson = Schema.fromJsonString(
  Schema.toCodecJson(
    Schema.StructWithRest(
      Schema.Struct({
        staticKeys: Schema.optionalKey(
          Schema.Record(GatewaySlot, Schema.Union([StaticKeyEntry, Secret])),
        ),
      }),
      [Schema.Record(GatewaySlot, Schema.Option(Stored))],
    ),
  ),
);

/** The connected credentials: `stored` in the format of gateways up to 0.3.0, and the other static keys. */
interface Snapshot {
  readonly stored: Readonly<Record<GatewaySlot, Option.Option<Stored>>>;
  readonly staticKeys: Readonly<Record<GatewaySlot, StaticKeyEntry>>;
}

/**
 * Returns the provider credential of `stored`. A ChatGPT login goes to its stored backend; another
 * credential goes to `override`, the upstream that the environment sets for its slot, or else to
 * the catalog's upstreams.
 */
const fromStored = (
  { upstream, credential }: Stored,
  override: Option.Option<CredentialUpstream>,
): LlmProvider => {
  switch (credential._tag) {
    case "ChatGptLogin":
      return LlmProvider.make({ upstream: Option.some(upstream), credential });
    case "AnthropicSubscriptionToken":
      return LlmProvider.make({ upstream: override, credential });
    case "AnthropicApiKey":
    case "OpenAiApiKey":
      return LlmProvider.make({
        upstream: override,
        credential: ApiKey.make({ key: credential.key }),
      });
  }
};

/** Returns the upstream override of `slot` in `upstreams`, if any. */
const overrideOf = (
  upstreams: UpstreamOverrides,
  slot: string,
): Option.Option<CredentialUpstream> =>
  Option.fromUndefinedOr(Object.entries(upstreams).find(([name]) => name === slot)?.[1]);

/** Returns `record` without `slot`. */
const without = <A>(record: Readonly<Record<GatewaySlot, A>>, slot: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== slot));

/** Returns `snapshot` with `slot` holding `held`, a credential in the stored format or `None`. */
const storing = (snapshot: Snapshot, slot: GatewaySlot, held: Option.Option<Stored>): Snapshot => ({
  stored: { ...snapshot.stored, [slot]: held },
  staticKeys: without(snapshot.staticKeys, slot),
});

/** Returns `snapshot` with the slot of `provider` holding its static key `key`. */
const keying = (
  snapshot: Snapshot,
  provider: ModelProvider,
  key: Redacted.Redacted<string>,
): Snapshot => ({
  stored: without(snapshot.stored, provider.slot),
  staticKeys: { ...snapshot.staticKeys, [provider.slot]: { provider: provider.id, key } },
});

const failed = (cause: { readonly _tag: string }) =>
  ProviderCredentialError.make({
    message: `Could not read or save provider credentials (${cause._tag}). Check the credential directory permissions.`,
  });

/**
 * The provider credentials that usine connects through the admin API: a static key for each
 * provider of the gateway's catalog that accepts one, and the subscription logins. They replace
 * the environment's credentials across reloads and restarts.
 */
export class ProviderCredentials extends Context.Service<
  ProviderCredentials,
  {
    readonly status: Effect.Effect<readonly ProviderConnection[], ProviderCredentialError>;
    readonly replace: (
      credential: ProviderCredential,
    ) => Effect.Effect<void, ProviderCredentialError | UnservedProvider>;
    /** Disconnects the provider whose slot or ID is `provider`. */
    readonly disconnect: (
      provider: string,
    ) => Effect.Effect<void, ProviderCredentialError | UnservedProvider>;
    /**
     * Returns `providers` with the connected credentials in place of the environment's, each sent
     * to the upstream that `upstreams` sets for its slot, if any.
     */
    readonly apply: (
      providers: LlmProviders,
      upstreams: UpstreamOverrides,
    ) => Effect.Effect<LlmProviders>;
  }
>()("@usine/gateway/credentials/store/ProviderCredentials") {
  static readonly layer = (directory: string) =>
    Layer.effect(
      ProviderCredentials,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const crypto = yield* Crypto.Crypto;
        const { catalog } = yield* GatewaySettings;
        const settings = yield* SettingsInForce;
        const logins = yield* ChatGptLogins;
        const lock = yield* Semaphore.make(1);
        const file = `${directory}/provider-credentials.json`;
        let snapshot: Snapshot = { stored: {}, staticKeys: {} };
        /** The auth files of ignored ChatGPT logins, which the next save deletes with their records. */
        let orphaned: ReadonlyArray<HostFilePath> = [];
        if (yield* fs.exists(file).pipe(Effect.mapError(failed))) {
          const { staticKeys = {}, ...stored } = yield* fs
            .readFileString(file)
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SnapshotJson)),
              Effect.mapError(failed),
            );
          const entries = Object.entries(stored);
          const misplaced = entries.flatMap(([slot, held]) =>
            Option.isSome(held) &&
            !Option.exists(ownerOf(catalog, held.value), (owner) => owner.slot === slot)
              ? [{ slot, kind: held.value._tag }]
              : [],
          );
          for (const fields of misplaced)
            yield* Effect.logWarning(
              "Ignored a stored provider credential under a slot whose provider doesn't accept it",
              { file, ...fields },
            );
          const keys: Array<readonly [string, StaticKeyEntry]> = [];
          for (const [slot, held] of Object.entries(staticKeys)) {
            const owner = keyedProvider(catalog, slot);
            if (Option.isNone(owner)) {
              yield* Effect.logWarning(
                "Ignored a stored static key for a slot whose provider doesn't accept one",
                { file, slot },
              );
              continue;
            }
            if (Redacted.isRedacted(held)) {
              keys.push([slot, { provider: owner.value.id, key: held }]);
              continue;
            }
            if (held.provider !== owner.value.id) {
              yield* Effect.logWarning(
                "Ignored a stored static key connected for another provider than its slot's",
                { file, slot, provider: held.provider, slotProvider: owner.value.id },
              );
              continue;
            }
            keys.push([slot, held]);
          }
          orphaned = misplaced.flatMap(({ slot }) =>
            Option.toArray(
              Option.flatMap(Option.flatten(Option.fromUndefinedOr(stored[slot])), (held) =>
                held.credential._tag === "ChatGptLogin"
                  ? Option.some(held.credential.authFile)
                  : Option.none(),
              ),
            ),
          );
          snapshot = {
            stored: Object.fromEntries(
              entries.filter(([slot]) => !misplaced.some((ignored) => ignored.slot === slot)),
            ),
            staticKeys: Object.fromEntries(keys),
          };
        }
        const apply = (providers: LlmProviders, upstreams: UpstreamOverrides) =>
          Effect.succeed(
            Object.entries(snapshot.staticKeys).reduce<LlmProviders>(
              (applied, [slot, { key }]) => ({
                ...applied,
                [slot]: LlmProvider.make({
                  upstream: overrideOf(upstreams, slot),
                  credential: ApiKey.make({ key }),
                }),
              }),
              Object.entries(snapshot.stored).reduce<LlmProviders>(
                (applied, [slot, held]) =>
                  Option.match(held, {
                    onNone: () => without(applied, slot),
                    onSome: (value) => ({
                      ...applied,
                      [slot]: fromStored(value, overrideOf(upstreams, slot)),
                    }),
                  }),
                providers,
              ),
            ),
          );
        const initial = yield* settings.current;
        yield* settings.replace({
          ...initial,
          providers: yield* apply(initial.providers, initial.upstreams),
        });
        const save = Effect.fn("ProviderCredentials.save")(function* (
          next: Snapshot,
          provider: GatewaySlot,
        ) {
          yield* Effect.annotateCurrentSpan({ provider });
          const uuid = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
          const temporary = `${file}.${uuid}`;
          const text = yield* Schema.encodeEffect(SnapshotJson)({
            ...next.stored,
            staticKeys: next.staticKeys,
          }).pipe(Effect.orDie);
          yield* fs
            .makeDirectory(directory, { recursive: true, mode: 0o700 })
            .pipe(
              Effect.andThen(fs.writeFileString(temporary, text, { mode: 0o600, flag: "wx" })),
              Effect.andThen(fs.rename(temporary, file)),
              Effect.mapError(failed),
            );
          const previous = Option.flatten(Option.fromUndefinedOr(snapshot.stored[provider]));
          snapshot = next;
          const current = yield* settings.current;
          yield* settings.replace({
            ...current,
            providers: yield* apply(current.providers, current.upstreams),
          });
          const kept = Object.values(next.stored).flatMap((held) =>
            Option.isSome(held) && held.value.credential._tag === "ChatGptLogin"
              ? [held.value.credential.authFile]
              : [],
          );
          const dropped = [
            ...(Option.isSome(previous) && previous.value.credential._tag === "ChatGptLogin"
              ? [previous.value.credential.authFile]
              : []),
            ...orphaned,
          ].filter((authFile) => !kept.includes(authFile));
          orphaned = [];
          for (const authFile of dropped)
            yield* fs.remove(authFile, { force: true }).pipe(Effect.mapError(failed));
          if (dropped.length > 0)
            yield* Effect.logInfo("Deleted the auth files of ChatGPT logins no longer saved", {
              provider,
              deleted: dropped.length,
            });
          yield* Effect.logInfo("Provider credential updated", {
            provider,
            connected:
              Option.isSome(Option.flatten(Option.fromUndefinedOr(next.stored[provider]))) ||
              provider in next.staticKeys,
          });
        }, Effect.uninterruptible);
        /** Returns the stored credential of a login; a ChatGPT login is written to its own auth file first. */
        const heldLogin = ({ login, secret }: LoginSecret) =>
          Effect.gen(function* () {
            switch (login) {
              case "claude":
                return {
                  _tag: "AnthropicProvider",
                  upstream: anthropic.protocols[0].upstream,
                  credential: AnthropicSubscriptionToken.make({ token: secret }),
                } satisfies Stored;
              case "chatgpt": {
                const uuid = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
                const authFile = HostFilePath.make(`${directory}/codex-${uuid}.json`);
                yield* Effect.fromResult(tokensFromAuthFile(authFile, Redacted.value(secret))).pipe(
                  Effect.mapError(failed),
                );
                yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
                  Effect.andThen(
                    fs.writeFileString(authFile, Redacted.value(secret), {
                      mode: 0o600,
                      flag: "wx",
                    }),
                  ),
                  Effect.mapError(failed),
                );
                yield* readAuthFile(authFile).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.mapError(() =>
                    ProviderCredentialError.make({
                      message: "Expected a Codex ChatGPT login with access and refresh tokens.",
                    }),
                  ),
                );
                const chatGpt = ChatGptLogin.make({
                  authFile,
                  tokenUrl: CredentialUpstream.make(CHATGPT_TOKEN_URL),
                });
                yield* logins.reload(chatGpt).pipe(Effect.mapError(failed));
                return {
                  _tag: "OpenAiProvider",
                  upstream: CHATGPT_UPSTREAM,
                  credential: chatGpt,
                } satisfies Stored;
              }
            }
          });
        const unserved = (provider: string, message: string) =>
          UnservedProvider.make({
            provider,
            message: `${message} Install the @usine/gateway release that matches the orchestrator.`,
          });
        return {
          apply,
          status: Effect.gen(function* () {
            const { providers } = yield* settings.current;
            return yield* Effect.forEach(catalog.providers, (provider) =>
              Effect.gen(function* () {
                const held = Option.fromUndefinedOr(providers[provider.slot]);
                const credential = Option.map(held, (value) => value.credential);
                let expiresAt: string | null = null;
                let lastRefresh: string | null = null;
                if (Option.isSome(credential) && credential.value._tag === "ChatGptLogin") {
                  const tokens = yield* readAuthFile(credential.value.authFile).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.mapError(failed),
                  );
                  expiresAt = Option.getOrNull(Option.map(tokens.expiresAt, DateTime.formatIso));
                  lastRefresh = Option.getOrNull(
                    Option.map(tokens.lastRefresh, DateTime.formatIso),
                  );
                }
                return {
                  provider: provider.slot,
                  ...providerEntry(provider),
                  credential: Option.getOrNull(Option.map(held, credentialKind)),
                  expiresAt,
                  lastRefresh,
                  refreshable:
                    Option.isSome(credential) && credential.value._tag === "ChatGptLogin",
                };
              }),
            );
          }).pipe(Effect.withSpan("ProviderCredentials.status")),
          replace: Effect.fn("ProviderCredentials.replace")((credential: ProviderCredential) =>
            lock.withPermit(
              Effect.gen(function* () {
                const named =
                  credential._tag === "StaticKey" ? credential.provider : credential.login;
                yield* Effect.annotateCurrentSpan({ credential: credential._tag, named });
                const provider = yield* Option.match(
                  credential._tag === "StaticKey"
                    ? credential.providerIn(catalog)
                    : signingIn(catalog, credential.login),
                  {
                    onNone: () =>
                      unserved(
                        named,
                        credential._tag === "StaticKey"
                          ? `The gateway serves no provider ${named} that accepts a static key.`
                          : `The gateway serves no provider that signs in with ${named}.`,
                      ),
                    onSome: Effect.succeed,
                  },
                );
                yield* Effect.annotateCurrentSpan({ provider: provider.slot });
                const next = yield* credential._tag === "LoginSecret"
                  ? Effect.map(heldLogin(credential), (held) =>
                      storing(snapshot, provider.slot, Option.some(held)),
                    )
                  : Effect.succeed(
                      Option.match(storedKey(provider, credential.secret), {
                        onNone: () => keying(snapshot, provider, credential.secret),
                        onSome: (stored) => storing(snapshot, provider.slot, Option.some(stored)),
                      }),
                    );
                yield* save(next, provider.slot);
              }),
            ),
          ),
          disconnect: Effect.fn("ProviderCredentials.disconnect")((name: string) =>
            lock.withPermit(
              Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan({ named: name });
                const { slot } = yield* Option.match(catalog.find(name), {
                  onNone: () => unserved(name, `The gateway serves no provider ${name}.`),
                  onSome: Effect.succeed,
                });
                yield* save(storing(snapshot, slot, Option.none()), slot);
              }),
            ),
          ),
        };
      }),
    );
}
