import { RepositoryName } from "@usine/core/repository";
import { type AccountType, GitHubAccount } from "@usine/github/account";
import { Option } from "effect";
import { assert, describe, it } from "vitest";
import { organizationGuidance, suggestedOrganization } from "./organization";

const account = (login: string, type: AccountType) => GitHubAccount.make({ login, type });
const names = (...repositories: ReadonlyArray<string>) =>
  repositories.map((repository) => RepositoryName.make(repository));

const humans = account("Humans-Connexion", "Organization");

describe("suggestedOrganization", () => {
  it("is the login of the one owner when it's an organization", () => {
    assert.strictEqual(suggestedOrganization([humans]), "Humans-Connexion");
  });

  it("is empty for a user, an owner GitHub doesn't know, several owners, or none", () => {
    assert.strictEqual(suggestedOrganization([account("andril-huco", "User")]), "");
    assert.strictEqual(suggestedOrganization([account("acme", "Unknown")]), "");
    assert.strictEqual(suggestedOrganization([humans, account("acme", "Organization")]), "");
    assert.strictEqual(suggestedOrganization([]), "");
  });
});

describe("organizationGuidance", () => {
  it("keeps the personal-account hint without registry repositories", () => {
    assert.deepStrictEqual(organizationGuidance([], []), {
      hint: "Leave this blank to create the App on your personal account.",
      link: Option.none(),
      warning: Option.none(),
    });
  });

  it("says who can create and install the App of an organization", () => {
    assert.deepStrictEqual(
      organizationGuidance(
        [humans],
        names("humans-connexion/OSports_Odoo", "Humans-Connexion/web"),
      ),
      {
        hint: "Humans-Connexion owns humans-connexion/OSports_Odoo and Humans-Connexion/web, so the App must belong to Humans-Connexion. An owner of Humans-Connexion, or a GitHub App manager in Humans-Connexion, can create it there; only an owner can install it.",
        link: Option.none(),
        warning: Option.none(),
      },
    );
  });

  it("asks a user to sign in to GitHub as that user", () => {
    assert.strictEqual(
      organizationGuidance([account("andril-huco", "User")], names("andril-huco/odoo")).hint,
      "andril-huco owns andril-huco/odoo. Leave this blank and sign in to GitHub as andril-huco to create the App.",
    );
  });

  it("offers both choices when GitHub couldn't say what the owner is", () => {
    assert.strictEqual(
      organizationGuidance([account("acme", "Unknown")], names("acme/app")).hint,
      "Enter acme if it's an organization; leave this blank if it's your personal account.",
    );
  });

  it("asks to correct a repository whose owner GitHub doesn't have, with the guide", () => {
    assert.deepStrictEqual(
      organizationGuidance([account("YOUR_ORG", "Missing")], names("YOUR_ORG/YOUR_REPO")),
      {
        hint: "GitHub has no account named YOUR_ORG. Correct YOUR_ORG/YOUR_REPO in the registry before you create the App.",
        link: Option.some({
          label: "Change the registry",
          url: "https://docs.usine.dev/guides/fix-github-access/#change-the-registry",
        }),
        warning: Option.none(),
      },
    );
  });

  it("guides for the first of several owners and warns that one installation covers one account", () => {
    const guidance = organizationGuidance(
      [humans, account("andril-huco", "User"), account("acme", "Unknown"), account("b", "User")],
      names("Humans-Connexion/OSports_Odoo", "andril-huco/odoo", "acme/app", "b/c"),
    );
    assert.strictEqual(
      guidance.hint,
      "Humans-Connexion owns Humans-Connexion/OSports_Odoo, so the App must belong to Humans-Connexion. An owner of Humans-Connexion, or a GitHub App manager in Humans-Connexion, can create it there; only an owner can install it.",
    );
    assert.deepStrictEqual(
      guidance.warning,
      Option.some(
        "The registry has repositories on Humans-Connexion, andril-huco, and 2 more. usine works with one App installation, which covers one account, so keep the repositories of one account.",
      ),
    );
    assert.deepStrictEqual(
      organizationGuidance([humans, account("acme", "Unknown")], names("acme/app")).warning,
      Option.some(
        "The registry has repositories on Humans-Connexion and acme. usine works with one App installation, which covers one account, so keep the repositories of one account.",
      ),
    );
  });
});
