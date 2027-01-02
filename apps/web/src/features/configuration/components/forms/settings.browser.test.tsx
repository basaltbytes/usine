// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import type { Schema } from "effect";
import { configurationQuery } from "~/lib/configuration/queries";
import { RuleFields } from "./rule";
import { SettingsFields } from "~/features/configuration/components/forms/settings";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { enterEffort } from "~/lib/testing/effort";
import { enterModel } from "~/lib/testing/model";
import "~/index.css";

const renderSettings = (
  rule?: Schema.JsonObject,
  settings: Schema.JsonObject = { ci_poll_interval: 60 },
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(modelCatalogQuery().queryKey, modelCatalog);
  if (rule !== undefined)
    client.setQueryData(configurationQuery().queryKey, configurationFixture());
  const Fields = rule === undefined ? SettingsFields : RuleFields;
  const changes: Array<Schema.JsonObject> = [];
  const Form = () => {
    const [value, setValue] = useState<Schema.JsonObject>(rule ?? { settings });
    return (
      <Fields
        value={value}
        onChange={(next) => {
          changes.push(next);
          setValue(next);
        }}
        problems={[]}
      />
    );
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Form />
      </QueryClientProvider>,
    ),
  );
  return {
    changes,
    unmount: () => {
      root.unmount();
      host.remove();
    },
  };
};

it("writes the supervisor's brain under settings.supervisor and removes it when unchecked", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const supervisor = page.getByRole("checkbox", { name: "Run a supervisor", exact: true });
    await supervisor.click();
    await expect.element(supervisor).toBeChecked();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toStrictEqual({
      settings: {
        ci_poll_interval: 60,
        supervisor: { harness: "", model: "" },
      },
    });

    await page.getByRole("combobox", { name: "Supervisor harness", exact: true }).click();
    await page.getByRole("option", { name: "Claude Code", exact: true }).click();
    const model = page.getByRole("combobox", { name: "Supervisor model", exact: true });
    await enterModel(model, "claude-opus-5");
    const effort = page.getByRole("combobox", { name: "Supervisor effort", exact: true });
    await enterEffort(effort, "persistent");
    expect(changes.at(-1)).toStrictEqual({
      settings: {
        ci_poll_interval: 60,
        supervisor: { harness: "claude", model: "claude-opus-5", effort: "persistent" },
      },
    });

    await supervisor.click();
    await expect.element(supervisor).not.toBeChecked();
    await expect.element(model).not.toBeInTheDocument();
    expect(changes.at(-1)).toStrictEqual({ settings: { ci_poll_interval: 60 } });
  } finally {
    unmount();
  }
});

it("keeps the persona when disabling the supervisor and removes it when cleared", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const supervisor = page.getByRole("checkbox", { name: "Run a supervisor", exact: true });
    await supervisor.click();
    const persona = page.getByRole("textbox", { name: "Supervisor persona", exact: true });
    const text = "# Queue\nReview the oldest pull request first.";
    await persona.fill(text);
    await supervisor.click();
    expect(changes.at(-1)).toStrictEqual({
      settings: { ci_poll_interval: 60, supervisor_persona: text },
    });
    await persona.fill("");
    expect(changes.at(-1)).toStrictEqual({ settings: { ci_poll_interval: 60 } });
  } finally {
    unmount();
  }
});

it("offers, by label, only the supervisor harnesses that saving admits, and writes the chosen ID", async () => {
  const { changes, unmount } = renderSettings();
  try {
    await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
    await page.getByRole("combobox", { name: "Supervisor harness", exact: true }).click();
    await expect.element(page.getByRole("option", { name: "Codex", exact: true })).toBeVisible();
    expect(
      page
        .getByRole("listbox")
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    ).toEqual(["Choose…", "Claude Code", "Codex", "Pi", "Antigravity"]);
    await page.getByRole("option", { name: "Codex", exact: true }).click();
    expect(changes.at(-1)).toStrictEqual({
      settings: {
        ci_poll_interval: 60,
        supervisor: {
          harness: "codex",
          model: suggestedModels(modelCatalog, "codex")[0]?.id,
        },
      },
    });
  } finally {
    unmount();
  }
});

it("writes settings.allow_usage_credits when checked and removes it when unchecked", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const credits = page.getByRole("checkbox", { name: /^Allow usage credits/ });
    await expect.element(credits).not.toBeChecked();
    await credits.click();
    await expect.element(credits).toBeChecked();
    expect(changes.at(-1)).toStrictEqual({
      settings: { ci_poll_interval: 60, allow_usage_credits: true },
    });
    await credits.click();
    await expect.element(credits).not.toBeChecked();
    expect(changes.at(-1)).toStrictEqual({ settings: { ci_poll_interval: 60 } });
  } finally {
    unmount();
  }
});

it("removes the daily event turn limit when the admin clears the field", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const limit = page.getByRole("spinbutton", { name: "Supervisor event turns per day" });
    await limit.fill("7");
    expect(changes.at(-1)).toEqual({
      settings: { ci_poll_interval: 60, supervisor_event_turns_per_day: 7 },
    });
    await limit.fill("");
    expect(changes.at(-1)).toEqual({ settings: { ci_poll_interval: 60 } });
  } finally {
    unmount();
  }
});

// Catches a field that writes another limit, such as the attempt limit.
it("writes settings.max_reattach_minutes and removes it when the admin clears the field", async () => {
  const others = { ci_poll_interval: 60, max_attempt_minutes: 90 };
  const { changes, unmount } = renderSettings(undefined, others);
  try {
    const limit = page.getByRole("spinbutton", { name: "Reconnect limit (minutes)" });
    await limit.fill("7");
    expect(changes.at(-1)).toStrictEqual({ settings: { ...others, max_reattach_minutes: 7 } });
    await limit.fill("");
    expect(changes.at(-1)).toStrictEqual({ settings: others });
  } finally {
    unmount();
  }
});

// Catches a form that saves a default that the admin didn't choose, and a default that stays in the
// document once picked.
it("writes settings.repository_trust when the admin picks a value other than the default", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const trust = page.getByRole("combobox", { name: "Repository trust", exact: true });
    await expect.element(trust).toHaveValue("members");
    await page.getByRole("spinbutton", { name: "Maximum child sessions" }).fill("3");
    const others = { ci_poll_interval: 60, max_children: 3 };
    expect(changes.at(-1)).toStrictEqual({ settings: others });
    await trust.selectOptions("none");
    expect(changes.at(-1)).toStrictEqual({ settings: { ...others, repository_trust: "none" } });
    await trust.selectOptions("members");
    await expect.element(trust).toHaveValue("members");
    expect(changes.at(-1)).toStrictEqual({ settings: others });
  } finally {
    unmount();
  }
});

it("resumes a rule and removes its selector when the last repository is cleared", async () => {
  const rule = {
    name: "ready",
    paused: true,
    scope: { _tag: "Instance" },
    trigger: { on: "github.pr", if: "item.number > 0" },
    instruction: "Review this change.",
  };
  const { changes, unmount } = renderSettings(rule);
  try {
    await page.getByRole("checkbox", { name: "Paused" }).click();
    const repos = page.getByRole("textbox", { name: /Repository names/ });
    await repos.fill("acme/demo");
    expect(changes.at(-1)).toStrictEqual({
      ...rule,
      paused: false,
      selector: { repos: ["acme/demo"] },
    });
    await repos.fill("");
    expect(changes.at(-1)).toStrictEqual({ ...rule, paused: false });
  } finally {
    unmount();
  }
});

// Catches a name that writes the npm release tag of the other channel.
it("writes the release tag of the upgrade channel chosen by name", async () => {
  const { changes, unmount } = renderSettings();
  try {
    const channel = page.getByRole("combobox", { name: "Upgrade channel", exact: true });
    for (const [name, tag] of [
      ["Pre-release", "next"],
      ["Stable", "latest"],
    ] as const) {
      await channel.selectOptions(name);
      expect(changes.at(-1)).toStrictEqual({
        settings: { ci_poll_interval: 60, upgrade_channel: tag },
      });
    }
  } finally {
    unmount();
  }
});
