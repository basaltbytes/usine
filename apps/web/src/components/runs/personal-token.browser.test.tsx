// @module-tag timing
import { OperatorLogin } from "@usine/core/operator";
import { PersonalTokenView } from "@usine/api/run";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { PageHeader } from "~/components/page";
import { PersonalTokenLine } from "./personal-token";
import "~/index.css";

const renderFacts = (token: PersonalTokenView | null) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <PageHeader
        heading={<h1>Run</h1>}
        actionsBeside="never"
        facts={<PersonalTokenLine token={token} />}
      />,
    ),
  );
  return () => {
    flushSync(() => root.unmount());
    host.remove();
  };
};

const scope =
  "Attempts use octocat's GitHub token: access to every repository octocat can access, no expiry";
const hookOnly =
  "With permissions: read, only the pre-push hook stops pushes; nothing stops writes through the GitHub API";

it("names the operator's token, and for a read-only run what stops its writes", async () => {
  const login = OperatorLogin.make("octocat");
  const unmount = renderFacts(PersonalTokenView.make({ login, permissions: "read" }));
  try {
    await expect.element(page.getByText(scope)).toBeVisible();
    await expect.element(page.getByText(hookOnly)).toBeVisible();
  } finally {
    unmount();
  }
  const write = renderFacts(PersonalTokenView.make({ login, permissions: "write" }));
  try {
    await expect.element(page.getByText(scope)).toBeVisible();
    await expect.element(page.getByText(hookOnly)).not.toBeInTheDocument();
  } finally {
    write();
  }
});

it("shows no token line for a GitHub App", async () => {
  const unmount = renderFacts(null);
  try {
    await expect.element(page.getByRole("heading", { name: "Run" })).toBeVisible();
    await expect.element(page.getByText(/GitHub token/u)).not.toBeInTheDocument();
  } finally {
    unmount();
  }
});
