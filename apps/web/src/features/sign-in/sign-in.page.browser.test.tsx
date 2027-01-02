// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { SignInPage } from "./sign-in.page";
import { signInQuery } from "./queries";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    signInResponses: () => Promise<void>;
  }
}

it("consumes a link opened while the sign-in page is already mounted and removes the secret from the URL", async () => {
  await commands.signInResponses();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(signInQuery().queryKey, {
    github: false,
    uiUrl: null,
    signInLinkCommand: "npm run usine -- sign-in-link",
  });
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={queries}>
            <SignInPage error={undefined} />
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect.element(page.getByRole("heading", { name: "Sign in to usine" })).toBeVisible();
    window.location.hash = "link=expired-link";
    await expect
      .element(
        page.getByText(
          "This sign-in link expired or was already used. Run npm run usine -- sign-in-link for a new link.",
        ),
      )
      .toBeVisible();
    expect(window.location.hash).toBe("");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    queries.clear();
  }
});

it.each([{ device: "phone", width: 390, height: 844, theme: "light" }])(
  "shows first-member GitHub sign-in on $device in $theme",
  async ({ device, width, height, theme }) => {
    await page.viewport(width, height);
    document.documentElement.classList.toggle("dark", theme === "dark");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({ github: true, uiUrl: null, signInLinkCommand: "pnpm usine sign-in-link" });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      flushSync(() =>
        root.render(
          <AccessContext.Provider value={adminAccess}>
            <QueryClientProvider client={queries}>
              <SignInPage error={undefined} />
            </QueryClientProvider>
          </AccessContext.Provider>,
        ),
      );
      await expect.element(page.getByRole("heading", { name: "Sign in to usine" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Continue with GitHub" }))
        .toHaveAttribute("href", `${location.origin}/api/auth/github`);
      await expect
        .element(
          page.getByText(
            "Run pnpm usine sign-in-link in the instance folder to get a one-time sign-in link.",
          ),
        )
        .toBeVisible();
      await expect.element(page.getByRole("code")).toHaveTextContent("pnpm usine sign-in-link");
      await document.fonts.ready;
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`779-sign-in-${device}-${theme}`);
    } finally {
      flushSync(() => root.unmount());
      host.remove();
      queries.clear();
      globalThis.fetch = originalFetch;
      document.documentElement.classList.remove("dark");
    }
  },
);
