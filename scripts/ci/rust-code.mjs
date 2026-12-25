const token =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])'|r(#*)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"/gu;

// Blanks the comments and the literals of Rust source, except the literals in `keep`, and keeps
// every line and column in place.
export function rustCode(source, keep = []) {
  return source.replace(token, (match) =>
    keep.includes(match) ? match : match.replace(/[^\n]/gu, " "),
  );
}
