import { configurationQuery } from "~/lib/configuration/queries";
import { configurationFixture } from "~/lib/configuration/fixture";
import { administratorPermissions } from "@usine/core/access";
import { PermissionsContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { PageCommandsProvider } from "~/components/command-palette/context";
import { CommandPalette } from "~/components/command-palette/palette";
import { WithRouter } from "~/lib/testing/memory-router";
import { MembersPage } from "./members.page";
import { membersQuery } from "~/lib/members/queries";
import { GitHubIdentityView } from "@usine/api/github";
import { Member } from "@usine/api/auth";
import { Schema } from "effect";
import { gitHubIdentityQuery } from "./queries";
import "~/index.css";

const decodeIdentity = Schema.decodeUnknownSync(GitHubIdentityView);
const decodeMembers = Schema.decodeUnknownSync(Schema.Array(Member));

it("explains why a personal identity adds no member, and keeps the members and bindings", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(
    membersQuery().queryKey,
    decodeMembers([
      { id: 583231, login: "octocat", addedAt: 0, addedBy: "local admin" },
      { id: 2, login: "developer", addedAt: 0, addedBy: "octocat" },
    ]),
  );
  client.setQueryData(
    gitHubIdentityQuery().queryKey,
    decodeIdentity({ kind: "personal", login: "octocat", source: "gh" }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <PermissionsContext.Provider value={administratorPermissions}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <PageCommandsProvider>
                <CommandPalette
                  overview={ReadyOverview.make({
                    projects: [],
                    loops: [],
                    needsYou: [],
                    webPages: "all",
                  })}
                />
                <MembersPage />
              </PageCommandsProvider>
            </WithRouter>
          </QueryClientProvider>
        </PermissionsContext.Provider>,
      ),
    );
    await expect
      .element(
        page.getByText(
          "This instance acts on GitHub as octocat, so only octocat can sign in. Create a GitHub App to add members.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByLabelText("GitHub login")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add member" })).not.toBeInTheDocument();
    await expect.element(page.getByText("developer", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Add binding · developer" })).toBeVisible();
    await page.getByRole("button", { name: "Open commands" }).click();
    await page.getByRole("combobox").fill("Add member");
    await expect
      .element(page.getByRole("option", { name: "Add member", exact: true }))
      .not.toBeInTheDocument();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});

it("offers enabled member actions, preserves pending states, and confirms removal", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  let members = decodeMembers([
    { id: 1, login: "operator", addedAt: 0, addedBy: "operator" },
    { id: 2, login: "developer", addedAt: 0, addedBy: "operator" },
  ]);
  client.setQueryData(membersQuery().queryKey, members);
  client.setQueryData(
    gitHubIdentityQuery().queryKey,
    decodeIdentity({ kind: "app", login: "usine-test[bot]", app: "usine-test" }),
  );
  const requests: string[] = [];
  let finish = () => {};
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json(members);
    requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
    if (init?.method === "POST") {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      members = [
        ...members,
        ...decodeMembers([{ id: 3, login: "reviewer", addedAt: 0, addedBy: "operator" }]),
      ];
    } else members = members.filter(({ id }) => id !== 2);
    return Response.json({ ok: true });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <PermissionsContext.Provider value={administratorPermissions}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <PageCommandsProvider>
                <CommandPalette
                  overview={ReadyOverview.make({
                    projects: [],
                    loops: [],
                    needsYou: [],
                    webPages: "all",
                  })}
                />
                <MembersPage />
              </PageCommandsProvider>
            </WithRouter>
          </QueryClientProvider>
        </PermissionsContext.Provider>,
      ),
    );
    const search = async (text: string) => {
      await page.getByRole("button", { name: "Open commands" }).click();
      await page.getByRole("combobox").fill(text);
    };
    await search("Add member");
    await expect
      .element(page.getByRole("option", { name: "Add member", exact: true }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await page.getByLabelText("GitHub login").fill("reviewer");
    await search("Add member");
    await page.getByRole("option", { name: "Add member", exact: true }).click();
    await expect.poll(() => requests).toEqual(["POST /api/members"]);
    await search("Remove");
    await expect
      .element(page.getByRole("option", { name: "Remove · developer", exact: true }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    finish();
    await expect.element(page.getByLabelText("GitHub login")).toHaveValue("");
    await search("Remove developer");
    await page.getByRole("option", { name: "Remove · developer", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Confirm removal" })).toBeVisible();
    expect(requests).toHaveLength(1);
    await page.getByRole("button", { name: "Keep member" }).click();
    await search("Remove developer");
    await page.getByRole("option", { name: "Remove · developer", exact: true }).click();
    await page.getByRole("button", { name: "Confirm removal" }).click();
    await expect.poll(() => requests).toEqual(["POST /api/members", "DELETE /api/members/2"]);
    await expect.element(page.getByText("developer", { exact: true })).not.toBeInTheDocument();
    client.setQueryData(
      membersQuery().queryKey,
      members.filter(({ id }) => id === 1),
    );
    await search("Remove operator");
    await expect
      .element(page.getByRole("option", { name: "Remove · operator", exact: true }))
      .not.toBeInTheDocument();
  } finally {
    finish();
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = originalFetch;
  }
});
