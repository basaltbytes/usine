import { parse } from "postcss";

/** Only inline theme tokens used by the server pages. The app's imports include web fonts. */
export const authPageStyles = (theme: string, styles: string) => {
  const tokens = new Set(Array.from(styles.matchAll(/var\((--[\w-]+)\)/gu), (match) => match[1]));
  const light = new Map<string, string>();
  const dark = new Map<string, string>();
  for (const node of parse(theme).nodes) {
    const isTheme = node.type === "atrule" && node.name === "theme";
    const isPalette =
      node.type === "rule" && (node.selector === ":root" || node.selector === ".dark");
    if (!isTheme && !isPalette) continue;
    const palette = node.type === "rule" && node.selector === ".dark" ? dark : light;
    node.each((decl) => {
      if (decl.type === "decl" && tokens.has(decl.prop)) palette.set(decl.prop, decl.value);
    });
  }
  const root = (palette: ReadonlyMap<string, string>) =>
    `:root{${Array.from(palette, ([name, value]) => `${name}:${value};`).join("")}}`;
  return `${root(light)}@media (prefers-color-scheme: dark){${root(dark)}}\n${styles}`;
};
