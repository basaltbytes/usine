import { environmentFor } from "@usine/config/payload-slices";
import type { Stream } from "@usine/config/trigger";

/** Paths into the stream payload; list members use an index that the author can replace. */
export const payloadCompletions = (stream: Stream): readonly string[] => {
  const environment = environmentFor(stream);
  const paths: string[] = [];
  const visit = (path: string, type: string) => {
    paths.push(path);
    const element = /^list<(.+)>$/u.exec(type)?.[1];
    if (element !== undefined) visit(`${path}[0]`, element);
    else
      for (const field of environment.types.find((entry) => entry.name === type)?.fields ?? [])
        visit(`${path}.${field.name}`, field.type);
  };
  for (const variable of environment.variables) visit(variable.name, variable.type);
  return paths;
};

export const completionAt = (text: string, cursor: number) => {
  const prefix = /(?:item|repo)[\w.[\]]*$/u.exec(text.slice(0, cursor))?.[0] ?? "";
  return { prefix, start: cursor - prefix.length };
};

export type PayloadGroup = { readonly heading: string; readonly fields: readonly string[] };

/**
 * The payload paths under headings: one per variable for its plain fields, and one per field of a
 * variable that has fields of its own, such as `item.labels`.
 */
export const payloadGroups = (stream: Stream): readonly PayloadGroup[] => {
  const paths = payloadCompletions(stream);
  const parents = new Set(
    paths.flatMap((path) => {
      const segments = path.split(".");
      return segments.length > 2 ? [`${segments[0]}.${segments[1]?.replace(/\[0\]$/u, "")}`] : [];
    }),
  );
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const [root = path, second] = path.split(".");
    const nested = `${root}.${second?.replace(/\[0\]$/u, "")}`;
    const heading = second !== undefined && parents.has(nested) ? nested : root;
    groups.set(heading, [...(groups.get(heading) ?? []), path]);
  }
  return [...groups].map(([heading, fields]) => ({ heading, fields }));
};

/**
 * `text` with `field` in place of the path that ends at `cursor`, and the cursor after it. With
 * `braces`, a field outside `{{ }}` is wrapped in them.
 */
export const insertField = (
  text: string,
  cursor: number,
  field: string,
  braces: boolean = false,
) => {
  const token = completionAt(text, cursor);
  const inside = /\{\{\s*$/u.test(text.slice(0, token.start));
  const piece = braces && token.prefix.length === 0 && !inside ? `{{ ${field} }}` : field;
  return {
    text: text.slice(0, token.start) + piece + text.slice(cursor),
    cursor: token.start + piece.length,
  };
};
