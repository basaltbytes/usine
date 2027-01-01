import { ClockIcon, MarkGithubIcon } from "@primer/octicons-react";
import type { PluginName } from "@usine/core/plugin";
import type { ComponentType } from "react";

type GlyphProps = { readonly size: number };

/** The Sentry mark, from Simple Icons (`sentry`). */
const SentryIcon = ({ size }: GlyphProps) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
    <path d="M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z" />
  </svg>
);

/** The tool that each plugin connects to, by the plugin's name. */
const tools: ReadonlyMap<
  string,
  { readonly name: string; readonly icon: ComponentType<GlyphProps> }
> = new Map([
  ["github", { name: "GitHub", icon: MarkGithubIcon }],
  ["schedule", { name: "Schedule", icon: ClockIcon }],
  ["sentry", { name: "Sentry", icon: SentryIcon }],
]);

type PluginMarkProps = { readonly plugin: PluginName };

/**
 * Renders the mark of the tool that `plugin` connects to, at 12px in the text color, with the
 * tool's name as accessible name, or nothing for a plugin without a mark. The desktop app has the
 * same marks in `plugin_mark_el`.
 */
export const PluginMark = ({ plugin }: PluginMarkProps) => {
  const tool = tools.get(plugin);
  if (tool === undefined) return null;
  const { name, icon: Glyph } = tool;
  return (
    <span role="img" aria-label={name} className="flex shrink-0">
      <Glyph size={12} />
    </span>
  );
};
