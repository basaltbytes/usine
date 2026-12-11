import { Schema } from "effect";
import type { Page } from "playwright";

export const bindingEditorResponses = async (
  { page }: { readonly page: Page },
  configuration: string,
) => {
  const { RoleBinding } = await import("@usine/core/access");
  const { ConfigurationView } = await import("@usine/api/configuration");
  const initial = Schema.decodeUnknownSync(ConfigurationView)(JSON.parse(configuration));
  const bindings = new Map(initial.bindings.map((binding) => [binding.name, binding]));
  const revisions: Array<{
    readonly number: number;
    readonly changes: ReadonlyArray<{
      readonly key: { readonly kind: string; readonly identifier: string };
      readonly before: Schema.Json;
      readonly after: Schema.Json;
    }>;
  }> = [];
  let number = 1;
  let refuse = true;
  await page.route("**/api/views/configuration", (route) =>
    route.fulfill({
      json: Schema.encodeSync(ConfigurationView)(
        ConfigurationView.make({ ...initial, bindings: [...bindings.values()] }),
      ),
    }),
  );
  /** The text of a binding's file, as far as these tests read it. */
  const text = (name: string) => `name: ${name}\n`;
  /** Writes a binding's value as block YAML, for these tests to read. */
  const yamlText = (value: Schema.JsonObject, indent = ""): string =>
    Object.entries(value)
      .map(([key, field]) =>
        Schema.is(Schema.JsonObject)(field)
          ? `${indent}${key}:\n${yamlText(field, `${indent}  `)}`
          : `${indent}${key}: ${String(field)}\n`,
      )
      .join("");
  /** The texts that the mocked draft endpoint wrote, with the value that each stands for. */
  const written = new Map<string, Schema.JsonObject>();
  await page.route("**/api/configuration/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const identifier = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    if (url.pathname.endsWith("/draft")) {
      const draft = Schema.decodeUnknownSync(Schema.JsonObject)(request.postDataJSON());
      const name = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
      const value = Schema.is(Schema.JsonObject)(draft.value)
        ? draft.value
        : (written.get(String(draft.text)) ?? null);
      const draftText = Schema.is(Schema.String)(draft.text) ? draft.text : yamlText(value ?? {});
      if (value !== null) written.set(draftText, value);
      return route.fulfill({
        json: { key: { kind: "binding", identifier: name }, value, text: draftText, problems: [] },
      });
    }
    if (url.pathname.startsWith("/api/configuration/templates/"))
      return route.fulfill({
        json: {
          key: { kind: "binding", identifier },
          value: { name: identifier, role: "viewer" },
          text: `${text(identifier)}role: viewer\n`,
          problems: [],
        },
      });
    if (identifier === "head") return route.fulfill({ json: { number } });
    if (identifier === "revisions")
      return route.fulfill({ json: { revisions: [...revisions].reverse(), nextBefore: null } });
    if (url.pathname.includes("/revisions/")) {
      const revision = revisions.find((entry) => entry.number === Number(identifier));
      return route.fulfill({
        json:
          revision === undefined
            ? null
            : {
                ...revision,
                can: { revertConfigurationRevision: { allowed: true } },
                changes: revision.changes.map((change) => ({
                  ...change,
                  beforeText: change.before === null ? "" : text(change.key.identifier),
                  afterText: change.after === null ? "" : text(change.key.identifier),
                })),
              },
      });
    }
    const key = { kind: "binding", identifier };
    const previous = bindings.get(identifier);
    if (request.method() === "GET")
      return previous === undefined
        ? route.fulfill({
            status: 404,
            json: {
              code: "configuration.not_found",
              data: { detail: "Binding not found" },
              message: 'Not found: "Binding not found"',
            },
          })
        : route.fulfill({
            json: {
              key,
              number,
              value: Schema.encodeSync(RoleBinding)(previous),
              text: text(identifier),
              can: {
                replaceConfigurationEntity: { allowed: true },
                deleteConfigurationEntity: { allowed: true },
              },
            },
          });
    const payload = Schema.decodeUnknownSync(Schema.JsonObject)(request.postDataJSON());
    if (refuse && request.method() === "PUT") {
      refuse = false;
      return route.fulfill({
        status: 422,
        json: {
          code: "configuration.invalid",
          data: {
            problems: [
              {
                entity: key,
                path: ["member"],
                message: "This member was removed. Choose another member.",
              },
            ],
          },
          message: "The configuration is invalid.",
        },
      });
    }
    const next =
      request.method() === "DELETE" ? null : Schema.decodeUnknownSync(RoleBinding)(payload.value);
    if (next === null) bindings.delete(identifier);
    else bindings.set(identifier, next);
    const revision = {
      number: ++number,
      actor: "alice-admin",
      time: "2026-11-04T10:00:00.000Z",
      message: payload.message ?? "",
      entities: [key],
      changes: [
        {
          key,
          before: previous === undefined ? null : Schema.encodeSync(RoleBinding)(previous),
          after: next === null ? null : Schema.encodeSync(RoleBinding)(next),
        },
      ],
    };
    revisions.push(revision);
    return route.fulfill({ json: revision });
  });
};
