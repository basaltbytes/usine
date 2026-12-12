import { expect, it, vi, afterEach } from "vitest";
import { loadClient, clientConfig } from "./client";
import { readSession, authApi, apiUrls } from "./api";
import { adminSessionJson } from "~/lib/testing/access";
import { changeStream } from "./stream";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("stops at the settings file if the API is missing or malformed", async () => {
  vi.stubGlobal("document", {});
  expect(clientConfig).toThrow("/usine-client.json");
  const fetch = vi.fn(async () => Response.json({ api: "relative" }));
  vi.stubGlobal("fetch", fetch);
  await expect(loadClient()).rejects.toThrow("/usine-client.json");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(clientConfig).toThrow("/usine-client.json");
});

it("uses the configured origin, sends credentials and copies CSRF from the session body", async () => {
  vi.stubGlobal("location", { origin: "https://ui.example" });
  vi.stubGlobal("document", { cookie: "" });
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit) => {
    if (input === "/usine-client.json") return Response.json({ api: "https://api.example" });
    requests.push(new Request(input, init));
    return requests.length === 1
      ? new Response(adminSessionJson().replace('"csrf":""', '"csrf":"from-body"'), {
          headers: { "content-type": "application/json" },
        })
      : Response.json({ ok: true });
  });
  await loadClient();
  await readSession();
  await authApi((client) => client.signOut());
  expect(requests.map((r) => [new URL(r.url).origin, r.credentials])).toEqual([
    ["https://api.example", "include"],
    ["https://api.example", "include"],
  ]);
  expect(requests[1]?.headers.get("x-usine-csrf")).toBe("from-body");
  const first = globalThis.document;
  vi.stubGlobal("document", {});
  expect(clientConfig).toThrow("/usine-client.json");
  await loadClient();
  await authApi((client) => client.signOut());
  expect(requests[2]?.headers.get("x-usine-csrf")).toBe("");
  vi.stubGlobal("document", first);
  expect(apiUrls().authentication.github({ query: {} })).toBe(
    "https://api.example/api/auth/github",
  );
});

it("resumes a silent connection from its last complete notice and stops after a 401", async () => {
  vi.stubGlobal("document", {});
  vi.useFakeTimers();
  const replace = vi.fn();
  vi.stubGlobal("location", { origin: "https://ui.example", replace });
  const notice = vi.fn();
  const state = vi.fn();
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit) => {
    if (input === "/usine-client.json") return Response.json({ api: "https://api.example" });
    if (new Headers(init.headers).has("last-event-id")) return new Response(null, { status: 401 });
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'id: 42\r\nevent: change\r\ndata: {"revision":42,"reset":true,"changes":[]}\r\n\r\n',
            ),
          );
          init.signal?.addEventListener("abort", () => controller.close());
        },
      }),
    );
  });
  vi.stubGlobal("fetch", fetch);
  await loadClient();
  const stop = changeStream.connect({ notice, state });
  try {
    await vi.advanceTimersByTimeAsync(45000);
    expect(notice).toHaveBeenCalledOnce();
    expect(state).toHaveBeenLastCalledWith("disconnected");
    await vi.advanceTimersByTimeAsync(61000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]?.[0]).toBe("https://api.example/api/changes");
    expect(fetch.mock.calls[2]?.[1]).toMatchObject({
      credentials: "include",
      headers: { "Last-Event-ID": "42" },
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith("/sign-in");
  } finally {
    stop();
  }
});
