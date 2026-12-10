import { type RepositoryName, splitRepositoryName } from "@usine/core/repository";
import type { GitHubAccount } from "@usine/api/github";
import { FIX_GITHUB_ACCESS_GUIDE } from "@usine/core/github-identity";
import { Option } from "effect";
import {
  changeRegistry,
  moreItems,
  organizationHint,
  ownerHint,
  severalOwners,
} from "~/features/setup/strings";

const CHANGE_REGISTRY_URL = `${FIX_GITHUB_ACCESS_GUIDE}#change-the-registry`;

/** The hint under the organization field, an optional guide link, and an optional warning. */
export type OrganizationGuidance = {
  readonly hint: string;
  readonly link: Option.Option<{ readonly label: string; readonly url: string }>;
  readonly warning: Option.Option<string>;
};

/** Joins `items` as `a`, `a and b`, `a, b, and c`, or, past three, `a, b, and 2 more`. */
const list = (items: ReadonlyArray<string>): string => {
  const shown = items.length > 3 ? [...items.slice(0, 2), moreItems(items.length - 2)] : items;
  if (shown.length <= 2) return shown.join(" and ");
  return `${shown.slice(0, -1).join(", ")}, and ${shown.at(-1)}`;
};

/** Returns the login of the only registry owner if it's an organization, otherwise `""`. */
export const suggestedOrganization = (owners: ReadonlyArray<GitHubAccount>): string => {
  const [owner, ...others] = owners;
  return owner?.type === "Organization" && others.length === 0 ? owner.login : "";
};

/**
 * Returns the organization field's guidance for the first of `owners`, with a warning when the
 * registry `repositories` have several owners.
 */
export const organizationGuidance = (
  owners: ReadonlyArray<GitHubAccount>,
  repositories: ReadonlyArray<RepositoryName>,
): OrganizationGuidance => {
  const [owner, ...others] = owners;
  if (owner === undefined)
    return { hint: organizationHint, link: Option.none(), warning: Option.none() };
  const owned = list(
    repositories.filter(
      (repository) =>
        splitRepositoryName(repository).owner.toLowerCase() === owner.login.toLowerCase(),
    ),
  );
  return {
    hint: ownerHint[owner.type](owner.login, owned),
    link:
      owner.type === "Missing"
        ? Option.some({ label: changeRegistry, url: CHANGE_REGISTRY_URL })
        : Option.none(),
    warning:
      others.length === 0
        ? Option.none()
        : Option.some(severalOwners(list(owners.map(({ login }) => login)))),
  };
};
