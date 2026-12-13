import { expect, it } from "@effect/vitest";
import { credentialRequest } from "../../src/credential/request.ts";

const upstream = new URL("https://provider.test/v1/messages");
const header = { name: "x-api-key", value: "provider-key" };

it("replaces the caller's key only on the configured origin and never follows redirects", () => {
  for (const [origin, expected] of [
    ["https://provider.test:443", header.value],
    ["https://elsewhere.test", null],
    ["http://provider.test", null],
    ["https://provider.test:444", null],
  ] as const) {
    const request = new Request(origin, {
      headers: { "X-Api-Key": "caller-key", accept: "application/json" },
      redirect: "follow",
    });
    const forwarded = credentialRequest(upstream, request, header);
    expect(forwarded.url).toBe(upstream.href);
    expect(forwarded.redirect).toBe("manual");
    expect(forwarded.headers.get(header.name)).toBe(expected);
    expect(forwarded.headers.get("accept")).toBe("application/json");
    expect(request.headers.get(header.name)).toBe("caller-key");
  }
});
