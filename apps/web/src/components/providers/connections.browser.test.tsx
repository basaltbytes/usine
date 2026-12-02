import {
  anthropic,
  ApiKeyCredential,
  CredentialUpstream,
  GatewaySlot,
  GatewayVariable,
  HeaderName,
  KeyHeader,
  ModelProvider,
  ModelProviderId,
  openai,
  opencodeGo,
  ProviderProtocol,
  RoutePattern,
  WireProtocol,
} from "@usine/core/agent/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Schema } from "effect";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { ProviderConnections } from "./connections";
import { timestampLabel } from "~/lib/strings";
import { providerEntry, type ProviderStatus } from "@usine/gateway/credentials";
import "~/index.css";

it.each([{ width: 390, height: 844, device: "phone" }])(
  "connects, cancels, and replaces provider credentials on $device",
  async ({ width, height, device }) => {
    await page.viewport(width, height);
    document.documentElement.classList.add("dark");
    await commands.reducedMotion(true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let state: ProviderStatus = {
      targets: [
        {
          target: "gateway",
          label: "usine-gateway",
          providers: [
            {
              provider: anthropic.slot,
              ...providerEntry(anthropic),
              credential: null,
              expiresAt: null,
              lastRefresh: null,
            },
            {
              provider: openai.slot,
              ...providerEntry(openai),
              credential: "subscription",
              expiresAt: "2027-01-01T00:00:00Z",
              lastRefresh: "2026-11-01T12:00:00Z",
            },
          ],
        },
      ],
      logins: [],
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login") && init?.method === "POST") {
        const login = {
          id: "login",
          target: "gateway",
          provider: "claude" as const,
          state: {
            status: "authorizing" as const,
            url: "https://claude.com/cai/oauth/authorize?code=true",
            code: null,
          },
        };
        state = { ...state, logins: [login] };
        return Response.json(login);
      }
      if (init?.method === "DELETE") {
        state = {
          ...state,
          logins: [
            { id: "login", target: "gateway", provider: "claude", state: { status: "cancelled" } },
          ],
        };
        return Response.json({ ok: true });
      }
      if (url.endsWith("/key")) {
        state = {
          ...state,
          targets: state.targets.map((target) =>
            "error" in target
              ? target
              : {
                  ...target,
                  providers: target.providers.map((provider) =>
                    provider.provider === "anthropic-messages"
                      ? { ...provider, credential: "api-key" }
                      : provider,
                  ),
                },
          ),
        };
        return Response.json({ ok: true });
      }
      return Response.json(state);
    };
    const host = document.createElement("div");
    host.className = "mx-auto max-w-3xl bg-background p-5 text-foreground";
    document.body.append(host);
    const root = createRoot(host);
    try {
      flushSync(() =>
        root.render(
          <QueryClientProvider client={client}>
            <ProviderConnections />
          </QueryClientProvider>,
        ),
      );
      await expect
        .element(page.getByRole("button", { name: "Connect Claude", exact: true }))
        .toBeVisible();
      for (const instant of ["2027-01-01T00:00:00Z", "2026-11-01T12:00:00Z"]) {
        await expect
          .element(page.getByText(timestampLabel(instant), { exact: true }))
          .toBeVisible();
        expect(host.textContent).not.toContain(instant);
      }
      await document.fonts.ready;
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`960-providers-${device}`);
      state = {
        ...state,
        targets: [
          {
            target: "unavailable",
            label: "Unavailable gateway",
            error: "Check gateway SSH access.",
          },
          ...state.targets,
        ],
      };
      await client.invalidateQueries();
      await expect.element(page.getByText("Check gateway SSH access.")).toBeVisible();
      await page.getByRole("button", { name: "Connect Claude", exact: true }).click();
      await expect.element(page.getByRole("button", { name: "Open sign-in page" })).toBeVisible();
      await expect.element(page.getByLabelText("Code from Claude")).toBeVisible();
      await commands.configurationEditorScreenshot(`960-authorizing-${device}`);
      await page.getByRole("button", { name: "Cancel sign-in" }).click();
      await expect
        .element(page.getByText("Sign-in cancelled. You can connect again."))
        .toBeVisible();
      const details = host.querySelector("details");
      if (details === null) throw new Error("API-key form missing");
      details.open = true;
      await page.getByLabelText("API key", { exact: true }).first().fill("private-test-api-key");
      await page.getByRole("button", { name: "Save API key", exact: true }).first().click();
      const status = page.getByText("Connected · API key", { exact: true });
      await expect.element(status).toBeVisible();
      // On screen, the check stands for "Connected", and the status ends the provider's row.
      expect(status.element().querySelector(".sr-only")?.textContent).toBe("Connected · ");
      const row = status.element().closest("section");
      const name = row?.querySelector("h3")?.getBoundingClientRect();
      const note = status.element().getBoundingClientRect();
      if (row === null || row === undefined || name === undefined) throw new Error("Row missing");
      expect(Math.abs((name.top + name.bottom) / 2 - (note.top + note.bottom) / 2)).toBeLessThan(1);
      const content =
        row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
      expect(Math.abs(note.right - content)).toBeLessThan(1);
      await expect.element(page.getByLabelText("API key", { exact: true }).first()).toHaveValue("");
      expect(host.textContent).not.toContain("private-test-api-key");
    } finally {
      root.unmount();
      host.remove();
      client.clear();
      globalThis.fetch = originalFetch;
      await commands.reducedMotion(false);
    }
  },
);

it.each([
  {
    provider: anthropic.slot,
    message: "Claude Code not found on PATH. Install it to connect Claude.",
    unavailable: "Claude",
    available: "ChatGPT",
  },
])(
  "shows missing $unavailable and keeps $available controls",
  async ({ provider, message, unavailable, available }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const state: ProviderStatus = {
      targets: [
        {
          target: "local",
          label: "Local harnesses",
          providers: [anthropic, openai].map((entry) =>
            entry.slot === provider
              ? { provider: entry.slot, ...providerEntry(entry), error: message }
              : {
                  provider: entry.slot,
                  ...providerEntry(entry),
                  credential: null,
                  expiresAt: null,
                  lastRefresh: null,
                },
          ),
        },
      ],
      logins: [],
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json(state);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      flushSync(() =>
        root.render(
          <QueryClientProvider client={client}>
            <ProviderConnections />
          </QueryClientProvider>,
        ),
      );
      await expect.element(page.getByText(message)).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: `Connect ${available}`, exact: true }))
        .toBeVisible();
      expect(
        page.getByRole("button", { name: `Connect ${unavailable}`, exact: true }).elements(),
      ).toHaveLength(0);
      expect(host.querySelectorAll("details")).toHaveLength(1);
    } finally {
      root.unmount();
      host.remove();
      client.clear();
      globalThis.fetch = originalFetch;
    }
  },
);

const KeyRequest = Schema.Struct({
  target: Schema.String,
  provider: Schema.String,
  key: Schema.String,
});

it("connects the API key of a provider without a subscription login, with no sign-in", async () => {
  const plan = ModelProvider.make({
    id: ModelProviderId.make("test-plan"),
    slot: GatewaySlot.make("test-plan-chat"),
    label: "Test plan",
    protocols: [
      ProviderProtocol.make({
        protocol: WireProtocol.make("openai-chat-completions"),
        upstream: CredentialUpstream.make("https://plan.test/v1"),
        routes: [RoutePattern.make("/chat/completions")],
        key: KeyHeader.make({ header: HeaderName.make("authorization"), scheme: "bearer" }),
      }),
    ],
    credentials: [ApiKeyCredential.make({ variable: GatewayVariable.make("TEST_PLAN_API_KEY") })],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sent: Array<{ readonly method: string | undefined; readonly body: unknown }> = [];
  const keyed = new Set<string>();
  const state = (): ProviderStatus => ({
    targets: [
      {
        target: "gateway",
        label: "usine-gateway",
        providers: [
          {
            provider: plan.slot,
            ...providerEntry(plan),
            credential: keyed.has(plan.slot) ? "api-key" : null,
            expiresAt: null,
            lastRefresh: null,
          },
        ],
      },
    ],
    logins: [],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/api/providers/key")) {
      const body = Schema.decodeUnknownSync(KeyRequest)(JSON.parse(String(init?.body)));
      sent.push({ method: init?.method, body });
      keyed.add(body.provider);
      return Response.json({ ok: true });
    }
    return Response.json(state());
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ProviderConnections />
        </QueryClientProvider>,
      ),
    );
    await expect.element(page.getByRole("heading", { name: "Test plan" })).toBeVisible();
    expect(page.getByRole("button", { name: /^Connect /u }).elements()).toHaveLength(0);
    expect(host.querySelectorAll("details")).toHaveLength(0);
    await page.getByLabelText("API key", { exact: true }).fill("private-plan-key");
    await page.getByRole("button", { name: "Save API key", exact: true }).click();
    await expect
      .poll(() => sent)
      .toEqual([
        {
          method: "PUT",
          body: { target: "gateway", provider: "test-plan-chat", key: "private-plan-key" },
        },
      ]);
    await expect.element(page.getByText("Connected · API key", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Disconnect Test plan", exact: true }))
      .toBeVisible();
    expect(host.textContent).not.toContain("private-plan-key");
  } finally {
    root.unmount();
    host.remove();
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

it("shows each provider's mark before its name, with the vendor's dark drawing in the dark theme", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const state: ProviderStatus = {
    targets: [
      {
        target: "local",
        label: "Local harnesses",
        providers: [
          {
            provider: anthropic.slot,
            ...providerEntry(anthropic),
            error: "Claude Code not found on PATH. Install it to connect Claude.",
          },
          ...[openai, opencodeGo].map((entry) => ({
            provider: entry.slot,
            ...providerEntry(entry),
            credential: null,
            expiresAt: null,
            lastRefresh: null,
          })),
        ],
      },
    ],
    logins: [],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(state);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  /** Returns the heading of the row named `name`. */
  const heading = (name: string) =>
    page
      .getByRole("region", { name, exact: true })
      .getByRole("heading", { name, exact: true })
      .element();
  /** Returns whether each drawing of the row's mark is displayed. */
  const displayed = (name: string) =>
    [...heading(name).querySelectorAll("svg")].map(
      (drawing) => getComputedStyle(drawing).display !== "none",
    );
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <ProviderConnections />
        </QueryClientProvider>,
      ),
    );
    await expect
      .element(page.getByRole("heading", { name: "OpenCode Go", exact: true }))
      .toBeVisible();
    for (const name of ["Claude", "ChatGPT", "OpenCode Go"]) {
      const [mark, ...rest] = heading(name).childNodes;
      expect(mark instanceof HTMLElement && mark.dataset.slot).toBe("brand-mark");
      expect(rest.map((node) => node.textContent).join("")).toBe(name);
      expect(mark instanceof HTMLElement && mark.getAttribute("aria-hidden")).toBe("true");
    }
    const box = heading("OpenCode Go").querySelector("[data-slot=brand-mark]");
    expect(box?.getBoundingClientRect().width).toBe(16);
    expect(box?.getBoundingClientRect().height).toBe(20);

    document.documentElement.classList.remove("dark");
    expect(displayed("OpenCode Go")).toEqual([true, false]);
    expect(displayed("Claude")).toEqual([true]);
    document.documentElement.classList.add("dark");
    expect(displayed("OpenCode Go")).toEqual([false, true]);
    expect(displayed("ChatGPT")).toEqual([false, true]);
    expect(displayed("Claude")).toEqual([true]);
  } finally {
    root.unmount();
    host.remove();
    client.clear();
    globalThis.fetch = originalFetch;
  }
});
