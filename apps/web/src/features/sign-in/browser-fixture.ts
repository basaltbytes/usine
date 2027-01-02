import type { Page } from "playwright";
export const signInResponses = async ({ page }: { readonly page: Page }) => {
  await page.route("**/api/auth/info", (route) =>
    route.fulfill({
      json: { github: false, uiUrl: null, signInLinkCommand: "npm run usine -- sign-in-link" },
    }),
  );
  await page.route("**/api/auth/link/consume", (route) =>
    route.fulfill({
      status: 401,
      json: {
        code: "auth.link_invalid",
        data: { reason: "expired", signInLinkCommand: "npm run usine -- sign-in-link" },
        message:
          "This sign-in link expired or was already used. Run npm run usine -- sign-in-link for a new link.",
      },
    }),
  );
};
