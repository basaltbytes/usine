// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import type { Schema } from "effect";
import { ProvisionerFields } from "~/features/configuration/components/forms/provisioner";
import { workerFormCopy } from "~/features/configuration/strings";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import "~/index.css";

const renderProvisioner = (initial: Schema.JsonObject) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  const changes: Array<Schema.JsonObject> = [];
  const Form = () => {
    const [value, setValue] = useState<Schema.JsonObject>(initial);
    return (
      <ProvisionerFields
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
    cleanup: () => {
      root.unmount();
      host.remove();
    },
  };
};

it("disables boxd managed_sign_ins while isolated is checked and clears it when re-isolating", async () => {
  const { changes, cleanup } = renderProvisioner({
    name: "boxd-pool",
    kind: "ssh",
    root: "/home/boxd/.usine",
    provisioner: {
      provider: "boxd",
      token_env: "BOXD_API_KEY",
      snapshot: "usine-attempt",
    },
  });
  try {
    const isolated = page.getByRole("checkbox", { name: workerFormCopy.isolated, exact: true });
    const managedSignIns = page.getByRole("checkbox", {
      name: workerFormCopy.managedSignIns,
      exact: true,
    });

    await expect.element(isolated).toBeChecked();
    await expect.element(managedSignIns).toBeDisabled();
    await expect.element(managedSignIns).not.toBeChecked();

    await isolated.click();
    await expect.element(isolated).not.toBeChecked();
    await expect.element(managedSignIns).not.toBeDisabled();

    await managedSignIns.click();
    await expect.element(managedSignIns).toBeChecked();
    expect(changes.at(-1)).toMatchObject({
      provisioner: { isolated: false, managed_sign_ins: true },
    });

    await isolated.click();
    await expect.element(isolated).toBeChecked();
    await expect.element(managedSignIns).toBeDisabled();
    await expect.element(managedSignIns).not.toBeChecked();
    expect(JSON.stringify(changes.at(-1))).not.toContain("managed_sign_ins");
  } finally {
    cleanup();
  }
});
