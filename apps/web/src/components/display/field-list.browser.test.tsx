// @module-tag timing
import { Field } from "@usine/core/display";
import { StreamName } from "@usine/core/plugin";
import { Schema } from "effect";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FieldList, type FieldValues } from "./field-list";
import "~/index.css";

const decodeFields = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.Array(Field)));

/** One field of every input kind, as the server sends them. */
const fields = decodeFields([
  {
    key: "title",
    label: "Title",
    help: "Shown in Sentry.",
    input: { _tag: "Text" },
    required: true,
    default: "usine",
  },
  {
    key: "token",
    label: "Token",
    help: null,
    input: { _tag: "Secret", set: true },
    required: true,
    default: null,
  },
  {
    key: "limit",
    label: "Limit",
    help: null,
    input: { _tag: "Number" },
    required: false,
    default: 20,
  },
  {
    key: "enabled",
    label: "Enabled",
    help: null,
    input: { _tag: "Toggle" },
    required: false,
    default: true,
  },
  {
    key: "level",
    label: "Level",
    help: null,
    input: {
      _tag: "Choice",
      options: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
    },
    required: false,
    default: "high",
  },
  {
    key: "labels",
    label: "Labels",
    help: null,
    input: { _tag: "List" },
    required: false,
    default: ["bug", "p1"],
  },
  {
    key: "when",
    label: "When",
    help: null,
    input: { _tag: "Expression" },
    required: false,
    default: "payload.level > 2",
  },
]);

let host: HTMLDivElement;
let root: Root;
/** The last value that the form reported for each key. */
const changes = new Map<string, Schema.Json>();

beforeEach(() => {
  changes.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const Form = () => {
  const [values, setValues] = useState<FieldValues>({});
  return (
    <FieldList
      fields={fields}
      values={values}
      stream={StreamName.make("sentry.issue")}
      onChange={(key, value) => {
        changes.set(key, value);
        setValues((previous) => ({ ...previous, [key]: value }));
      }}
    />
  );
};

it("draws a control for every input kind, from the fields alone", async () => {
  flushSync(() => root.render(<Form />));
  const title = page.getByRole("textbox", { name: "Title" });
  await expect.element(title).toHaveValue("usine");
  await expect.element(title).toBeRequired();
  await expect.element(title).toHaveAccessibleDescription("Shown in Sentry.");

  // A secret shows whether one is set, never a value, and needs no new one.
  const token = page.getByLabelText("Token");
  await expect.element(token).toHaveAttribute("type", "password");
  await expect.element(token).toHaveValue("");
  await expect.element(token).toHaveAttribute("placeholder", "A value is set. Type to replace it.");
  await expect.element(token).not.toBeRequired();

  await expect.element(page.getByRole("spinbutton", { name: "Limit" })).toHaveValue(20);
  await expect.element(page.getByRole("switch", { name: "Enabled" })).toBeChecked();
  await expect.element(page.getByRole("combobox", { name: "Level" })).toHaveValue("high");
  await expect.element(page.getByRole("option", { name: "Low" })).toBeInTheDocument();
  await expect.element(page.getByRole("textbox", { name: "Labels" })).toHaveValue("bug\np1");
  const when = page.getByRole("textbox", { name: "When" });
  await expect.element(when).toHaveValue("payload.level > 2");
  await expect
    .element(when)
    .toHaveAccessibleDescription("A CEL expression on the payload of the sentry.issue stream.");
});

it("reports each change as the value of its field's key", async () => {
  flushSync(() => root.render(<Form />));
  await userEvent.fill(page.getByLabelText("Token"), "s3cret");
  await userEvent.fill(page.getByRole("spinbutton", { name: "Limit" }), "5");
  await page.getByRole("switch", { name: "Enabled" }).click();
  await userEvent.selectOptions(page.getByRole("combobox", { name: "Level" }), "low");
  await userEvent.fill(page.getByRole("textbox", { name: "Labels" }), "a\nb");
  await expect
    .poll(() => Object.fromEntries(changes))
    .toEqual({
      token: "s3cret",
      limit: 5,
      enabled: false,
      level: "low",
      labels: ["a", "b"],
    });
});

it("keeps a cleared Number or Choice empty instead of showing its default again", async () => {
  flushSync(() => root.render(<Form />));
  const limit = page.getByRole("spinbutton", { name: "Limit" });
  const level = page.getByRole("combobox", { name: "Level" });
  await userEvent.clear(limit);
  await userEvent.selectOptions(level, "");
  await expect.poll(() => Object.fromEntries(changes)).toEqual({ limit: null, level: null });
  await expect.element(limit).toHaveValue(null);
  await expect.element(level).toHaveValue("");
});
