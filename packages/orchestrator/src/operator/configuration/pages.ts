import {
  ConfigurationChangeCursor,
  type ConfigurationChangePart,
  ConfigurationEntityTextPage,
  type ConfigurationEntityView,
  ConfigurationRevisionChangePage,
  type ConfigurationRevisionDetailView,
} from "@usine/api/configuration";
import { Option } from "effect";
import { fillText, jsonBytes, textPage } from "../page.ts";

/** Returns the page of the text of `entity` from `offset` that fits `PAGE_BYTES` of JSON. */
export const configurationEntityTextPage = (
  entity: ConfigurationEntityView,
  offset: number,
): ConfigurationEntityTextPage =>
  textPage(entity.text, offset, (text, start, nextOffset) =>
    ConfigurationEntityTextPage.make({
      key: entity.key,
      number: entity.number,
      quarantined: entity.quarantine !== undefined,
      text,
      offset: start,
      length: entity.text.length,
      nextOffset,
    }),
  );

/**
 * Returns the page of `revision` that starts at `cursor`: one change, with as much of its text
 * before and then after the revision as fits `PAGE_BYTES` of JSON. Returns `None` when the
 * revision has no change at the cursor.
 */
export const configurationRevisionChangePage = (
  revision: ConfigurationRevisionDetailView,
  cursor: ConfigurationChangeCursor,
): Option.Option<ConfigurationRevisionChangePage> => {
  const shown = revision.changes[cursor.change];
  if (shown === undefined) return Option.none();
  const total = revision.changes.length;
  const texts = {
    before: shown.before === null ? null : shown.beforeText,
    after: shown.after === null ? null : shown.afterText,
  };
  const page = (
    slice: (part: ConfigurationChangePart, length: number) => { text: string; offset: number },
    next: ConfigurationChangeCursor | null,
  ) => {
    const side = (part: ConfigurationChangePart) => {
      const text = texts[part];
      return text === null ? null : { ...slice(part, text.length), length: text.length };
    };
    const fields = {
      number: revision.number,
      change: cursor.change,
      total,
      key: shown.key,
      before: side("before"),
      after: side("after"),
      next,
    };
    return ConfigurationRevisionChangePage.make(
      shown.position === undefined ? fields : { ...fields, position: shown.position },
    );
  };
  // The page without text, with a cursor and offsets as wide as any it can have.
  const envelope = jsonBytes(
    page(
      (_part, length) => ({ text: "", offset: length }),
      ConfigurationChangeCursor.make({
        change: total,
        part: "before",
        offset: Math.max(shown.beforeText.length, shown.afterText.length),
      }),
    ),
  );
  const parts: ReadonlyArray<ConfigurationChangePart> =
    cursor.part === "before" ? ["before", "after"] : ["after"];
  const entries = parts.flatMap((part) => {
    const text = texts[part];
    return text === null
      ? []
      : [{ part, text, view: (slice: string, offset: number) => ({ part, text: slice, offset }) }];
  });
  const offset = entries[0]?.part === cursor.part ? cursor.offset : 0;
  const { views, next } = fillText(entries, offset, envelope, false);
  const unfinished = next === null ? undefined : entries[next.index];
  const following =
    next !== null && unfinished !== undefined
      ? { change: cursor.change, part: unfinished.part, offset: next.offset }
      : cursor.change + 1 < total
        ? { change: cursor.change + 1, part: "before" as const, offset: 0 }
        : null;
  return Option.some(
    page(
      (part, length) => {
        const view = views.find((taken) => taken.part === part);
        if (view !== undefined) return { text: view.text, offset: view.offset };
        // An earlier page returned the text before the change, or a later one returns the text after.
        return { text: "", offset: part === "before" ? length : 0 };
      },
      following === null ? null : ConfigurationChangeCursor.make(following),
    ),
  );
};
