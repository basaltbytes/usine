import { PluginPackageName } from "@usine/config/plugin";
import { Option, Schema } from "effect";
import semver from "semver";

/** Where `usine plugin add` takes a plugin from. */
export type PluginSource =
  | {
      readonly _tag: "Npm";
      readonly name: PluginPackageName;
      /** The version, range or tag, or `None` for the newest version that the server accepts. */
      readonly spec: Option.Option<string>;
    }
  | {
      readonly _tag: "Git";
      /** The repository, as npm writes it in `package.json`. */
      readonly repository: string;
      readonly ref: Option.Option<string>;
    };

const NPM = /^((?:@[^/@]+\/)?[^/@]+)(?:@(.+))?$/u;
const OWNER_AND_NAME = "([A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+?)(?:\\.git)?/?";
const GITHUB = [
  new RegExp(`^(?:github:)?${OWNER_AND_NAME}$`, "u"),
  new RegExp(`^(?:git\\+)?https://github\\.com/${OWNER_AND_NAME}$`, "u"),
  new RegExp(`^(?:git\\+ssh://)?git@github\\.com[:/]${OWNER_AND_NAME}$`, "u"),
];

/**
 * Whether npm reads `spec` as a version, a range, or a tag of a package. npm takes as a tag any text
 * that a URL holds as it is, unless it reads as a path or a tarball.
 */
const isRegistrySpec = (spec: string): boolean =>
  semver.validRange(spec) !== null ||
  (encodeURIComponent(spec) === spec &&
    !spec.startsWith(".") &&
    !/\.(?:tgz|tar\.gz|tar)$/iu.test(spec));

const isPackageName = Schema.is(PluginPackageName);

/**
 * Parses `text`, a source that `npm install` takes: an npm package with or without a version or a
 * tag, or a GitHub repository with or without a ref. Also takes a local repository as a
 * `git+file:` URL. Returns `None` for any other source, such as a tarball or a folder.
 */
export const parsePluginSource = (text: string): Option.Option<PluginSource> => {
  const npm = NPM.exec(text);
  const name = npm?.[1];
  const spec = npm?.[2];
  if (name !== undefined && isPackageName(name) && (spec === undefined || isRegistrySpec(spec))) {
    return Option.some({ _tag: "Npm", name, spec: Option.fromUndefinedOr(spec) });
  }
  const hash = text.indexOf("#");
  const address = hash < 0 ? text : text.slice(0, hash);
  const ref = hash < 0 ? Option.none<string>() : Option.some(text.slice(hash + 1));
  if (Option.contains(ref, "")) return Option.none();
  if (/^git\+file:\/\/\/./u.test(address)) {
    return Option.some({ _tag: "Git", repository: address, ref });
  }
  const repository = GITHUB.map((form) => form.exec(address)?.[1]).find(
    (found) => found !== undefined,
  );
  return repository === undefined
    ? Option.none()
    : Option.some({ _tag: "Git", repository: `github:${repository}`, ref });
};

/** Returns `source` as `npm install` takes it. */
export const sourceText = (source: PluginSource): string =>
  source._tag === "Npm"
    ? `${source.name}${Option.match(source.spec, { onNone: () => "", onSome: (spec) => `@${spec}` })}`
    : `${source.repository}${Option.match(source.ref, { onNone: () => "", onSome: (ref) => `#${ref}` })}`;

/** Whether the dependency spec `spec` names the repository `repository`, at any ref. */
export const isFromRepository = (spec: string, repository: string): boolean =>
  spec.split("#")[0]?.toLowerCase() === repository.toLowerCase();

/** Whether the dependency spec `spec` names the repository of `source`, at the same ref. */
export const isSameRef = (
  spec: string,
  source: Extract<PluginSource, { readonly _tag: "Git" }>,
): boolean =>
  isFromRepository(spec, source.repository) &&
  Option.getOrElse(source.ref, () => "") === spec.split("#").slice(1).join("#");

/** Whether the dependency spec `spec` of a `package.json` names a Git repository. */
export const isGitSpec = (spec: string): boolean => /^(?:github:|git\+|git:)/u.test(spec);

/**
 * Returns the arguments of `usine` that install the plugin package `name` from `spec`, its version
 * or Git spec.
 */
export const addArguments = (name: string, spec: string): string => {
  if (isGitSpec(spec)) return `plugin add ${spec}`;
  return `plugin add ${semver.valid(spec) === null ? name : `${name}@${spec}`}`;
};

/** Returns the command of a global `usine` with {@link addArguments}. */
export const addCommand = (name: string, spec: string): string =>
  `usine ${addArguments(name, spec)}`;
