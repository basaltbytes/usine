import { UiOrigin } from "@usine/config/factory";
import { getDomain } from "tldts";
import { Effect, Option, Schema } from "effect";
import { isIP } from "node:net";

export const ServerOrigin = Schema.String.check(
  Schema.makeFilter(
    (value) => URL.canParse(value) && /^https?:/u.test(value) && new URL(value).origin === value,
  ),
);
export const DEFAULT_HOST = "127.0.0.1";
export const Host = Schema.NonEmptyString.check(
  Schema.makeFilter((value) => value === "localhost" || isIP(value) !== 0),
);
const flag = Schema.Boolean.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(false)),
  Schema.withConstructorDefault(Effect.succeed(false)),
);

export const deploymentFields = {
  host: Host.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_HOST)),
    Schema.withConstructorDefault(Effect.succeed(DEFAULT_HOST)),
  ),
  web: Schema.OptionFromOptionalKey(Schema.NonEmptyString).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<string>())),
  ),
  uiUrl: Schema.OptionFromOptionalKey(UiOrigin).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<UiOrigin>())),
  ),
  noWeb: flag,
  allowInsecureHttp: flag,
};

export const localUrl = ({ host, port }: { host: string; port: number }) => {
  const address = host === "0.0.0.0" ? DEFAULT_HOST : host === "::" ? "::1" : host;
  return `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
};
export const offLoopback = (host: string) =>
  host !== "localhost" && host !== "::1" && !host.startsWith("127.");

export const sameSite = (a: string, b: string) => {
  const left = new URL(a);
  const right = new URL(b);
  if (left.protocol !== right.protocol) return false;
  if (left.hostname === right.hostname) return true;
  const domain = getDomain(left.hostname, { allowPrivateDomains: true });
  return domain !== null && domain === getDomain(right.hostname, { allowPrivateDomains: true });
};
