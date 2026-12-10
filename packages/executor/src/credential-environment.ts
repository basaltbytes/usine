import { Schema } from "effect";

// ghHostsConfig returns YAML synchronously to credential-file callers.
// @effect-diagnostics-next-line schemaSync:off
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));

/**
 * Returns the gh `hosts.yml` content that authenticates github.com with `token` as `username`:
 * `x-access-token` for a GitHub App token, the account's login for a user's token.
 */
export const ghHostsConfig = (token: string, username: string): string =>
  `github.com:\n    user: ${quote(username)}\n    oauth_token: ${quote(token)}\n    git_protocol: https\n    users:\n        ${quote(username)}:\n            oauth_token: ${quote(token)}\n`;

/** The gh `config.yml` content, required next to `hosts.yml`. */
export const GH_CONFIG = 'version: "1"\n';

/**
 * Returns the environment variables that point git and gh at the credential files in
 * `directory`, with `username` as git's HTTPS user name. git reads `directory/token` and gh reads
 * `directory/hosts.yml` on each use, so renewing the token only requires rewriting those files.
 */
export const credentialEnvironment = (directory: string, username: string) =>
  ({
    GH_CONFIG_DIR: directory,
    GH_PROMPT_DISABLED: "1",
    USINE_GITHUB_TOKEN_FILE: `${directory}/token`,
    USINE_GITHUB_USERNAME: username,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1:
      '!f() { if [ "$1" = get ]; then echo "username=$USINE_GITHUB_USERNAME"; printf "password="; cat "$USINE_GITHUB_TOKEN_FILE"; echo; fi; }; f',
  }) satisfies Record<string, string>;
