import { installClient } from "./client";
import { isApiError } from "@usine/api/errors";
import { PullRequestNumber } from "@usine/core/item";
import { expect, it, vi } from "vitest";
import { authApi, redirectsToSignIn, viewsApi } from "./api";

const answer401 = (redirects: Array<string>) => {
  vi.stubGlobal("location", {
    origin: "http://localhost",
    replace: (path: string) => redirects.push(path),
  });
  vi.stubGlobal("document", {});
  installClient("http://localhost");
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { code: "auth.unauthenticated", data: {}, message: "Sign in to continue." },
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

it("rejects an API error with its code, its data, and the plain text of its message", async () => {
  vi.stubGlobal("location", { origin: "http://localhost" });
  vi.stubGlobal("document", {});
  installClient("http://localhost");
  vi.stubGlobal("fetch", async () =>
    Response.json(
      {
        code: "usine.item_not_found",
        data: { repository: "acme/my_repo", item: 7 },
        message: "Item acme/my\\_repo#7 isn't on the board.",
      },
      { status: 404 },
    ),
  );
  try {
    const error = await viewsApi((client) =>
      client.taskPage({
        params: { owner: "acme", repository: "my_repo", item: PullRequestNumber.make(7) },
      }),
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(isApiError(error, "usine.item_not_found")).toBe(true);
    expect(error).toMatchObject({
      message: "Item acme/my_repo#7 isn't on the board.",
      data: { repository: "acme/my_repo", item: 7 },
    });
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
