// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { assert, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the catalog.
import cases from "../../../../../../../packages/core/test/fixtures/model-options.json" with { type: "json" };
import { AgentFields } from "~/features/configuration/components/forms/agent";
import { SettingsFields } from "~/features/configuration/components/forms/settings";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { configurationQuery } from "~/lib/configuration/queries";
import { enterModel } from "~/lib/testing/model";
import "~/index.css";

const catalog = Schema.decodeUnknownSync(ModelCatalog)(cases.catalog);

/** Shows `Fields` for the stored form JSON `stored`, and returns what reads the current one. */
const mount = (Fields: typeof AgentFields, stored: Schema.JsonObject) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  client.setQueryData(modelCatalogQuery().queryKey, catalog);
  let current = stored;
  const Form = () => {
    const [value, setValue] = useState(stored);
    return (
      <Fields
        value={value}
        onChange={(next) => {
          current = next;
          setValue(next);
        }}
        problems={[]}
      />
    );
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Form />
      </QueryClientProvider>,
    ),
  );
  return () => current;
};

const pick = async (name: string, option: string | RegExp) => {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};

const labelOf = (effort: string) => {
  const choices = cases.controls.flatMap(({ choices }) => choices);
  const label = choices.find(({ id }) => id === effort)?.label;
  assert(label !== undefined);
  return new RegExp(`^${label}`, "u");
};

const forms = [
  {
    form: "an agent",
    Fields: AgentFields,
    prefix: "",
    store: (brain: Schema.JsonObject): Schema.JsonObject => ({
      name: "developer",
      ...brain,
      persona: "Implement.",
    }),
  },
  {
    form: "the supervisor",
    Fields: SettingsFields,
    prefix: "Supervisor ",
    store: (brain: Schema.JsonObject): Schema.JsonObject => ({
      settings: { ci_poll_interval: 60, supervisor: brain },
    }),
  },
];

// Catches a picked Default that stores a value in place of removing the key, a picked effort that
// isn't stored, and a change of the model or harness that sets, changes, or removes the effort. The
// desktop app reads the same cases.
it.each(forms.flatMap((form) => cases.changes.map((change) => ({ ...form, ...change }))))(
  "stores effort $effort for $form: $name",
  async ({ Fields, prefix, store, ...test }) => {
    const { harness, model, effort } = test.brain;
    const { change } = test;
    // An option that the form doesn't show has to stay too.
    const others = { options: { fast: true } };
    const brainOf = (next: string | null) => ({
      ...others,
      ...(next !== null && { effort: next }),
    });
    const value = mount(Fields, store({ harness, model, ...brainOf(effort) }));
    const label = (name: string) => (prefix === "" ? name : `${prefix}${name.toLowerCase()}`);
    if (change.harness !== undefined) {
      const { harnessDetails } = capabilitiesFixture();
      const shown = harnessDetails.find(({ id }) => id === change.harness)?.label;
      assert(shown !== undefined);
      await pick(label("Harness"), shown);
    }
    if (change.model !== undefined)
      await enterModel(
        page.getByRole("combobox", { name: label("Model"), exact: true }),
        change.model,
      );
    if (change.effort !== undefined)
      await pick(label("Effort"), change.effort === null ? /^Default/u : labelOf(change.effort));
    await expect.poll(value).toEqual(
      store({
        harness: change.harness ?? harness,
        model: change.model ?? expect.any(String),
        ...brainOf(test.effort),
      }),
    );
  },
);
