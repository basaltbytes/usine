import type { ItemRef } from "@usine/core/item";
import type { Issue } from "@usine/core/step/result";
import { Option } from "effect";
import { ItemMark } from "./mark";

type SourceItemProps = {
  readonly item: ItemRef;
  /** Whether the label links to the item. Pass `false` inside another link. */
  readonly linked?: boolean;
};

export const SourceItem = ({ item, linked = true }: SourceItemProps) =>
  linked && Option.isSome(item.url) ? (
    <a href={item.url.value.href} target="_blank" rel="noreferrer">
      {item.label}
    </a>
  ) : (
    <span>{item.label}</span>
  );

type OpenedIssueProps = { readonly issue: Issue };

export const OpenedIssue = ({ issue }: OpenedIssueProps) => (
  <span className="inline-flex items-baseline gap-1">
    <ItemMark item={{ kind: "issue", number: issue.number, state: null, url: issue.url.href }} />
    {issue.title}
  </span>
);
