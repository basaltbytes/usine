import type { Page } from "playwright";
export const signInResponses = async ({ page }: { readonly page: Page }) => {
  await page.route("**/api/auth/info", (route) =>
    route.fulfill({ json: { github: false, uiUrl: null } }),
  );
  await page.route("**/api/auth/link/consume", (route) =>
    route.fulfill({
      status: 401,
      json: {
        code: "auth.link_invalid",
        data: { reason: "expired" },
        message:
          "This sign-in link expired or was already used. Run usine sign-in-link for a new link.",
      },
    }),
  );
};
