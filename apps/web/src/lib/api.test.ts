import { expect, it, vi } from "vitest";
import { authApi, redirectsToSignIn } from "./api";

const answer401 = (redirects: Array<string>) => {
  vi.stubGlobal("location", { origin: "http://localhost" });
  vi.stubGlobal("window", { location: { replace: (path: string) => redirects.push(path) } });
  vi.stubGlobal("document", { cookie: "" });
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { error: "AuthenticationError", message: "Sign in to continue." },
      { status: 401 },
    ),
  );
};

it("redirects an expired session to sign-in before protected page queries load", async () => {
  const redirects: Array<string> = [];
  answer401(redirects);
  try {
    await expect(authApi((client) => client.session())).rejects.toThrow("Sign in to continue.");
    expect(redirects).toEqual(["/sign-in"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the sign-in page when a sign-in step is refused", async () => {
  const redirects: Array<string> = [];
  answer401(redirects);
  try {
    await expect(
      authApi((client) => client.consumeLink({ payload: { token: "expired" } })),
    ).rejects.toThrow("Sign in to continue.");
    expect(redirects).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("sends a 401 to sign-in for the session and for every path outside /api/auth/", () => {
  expect(redirectsToSignIn("http://localhost/api/auth/session")).toBe(true);
  expect(redirectsToSignIn("http://localhost/api/members")).toBe(true);
  expect(redirectsToSignIn("http://localhost/api/overview")).toBe(true);
  expect(redirectsToSignIn("http://localhost/api/auth/link/consume")).toBe(false);
  expect(redirectsToSignIn("http://localhost/api/auth/device/poll")).toBe(false);
});
