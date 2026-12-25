const token =
  /\/\/[^\n]*|\/\*|'(?:\\(?:u\{[^}]*\}|x..|.)|[^'\\\n])'|r(#*)"([\s\S]*?)"\1|"((?:\\[\s\S]|[^"\\])*)"/gu;

// Block comments nest in Rust. `start` is behind the opening mark of the outer comment.
function commentEnd(source, start) {
  const mark = /\/\*|\*\//gu;
  mark.lastIndex = start;
  for (let depth = 1; depth > 0;) {
    const match = mark.exec(source);
    if (!match) return source.length;
    depth += match[0] === "/*" ? 1 : -1;
  }
  return mark.lastIndex;
}

// Blanks the comments and the literals of Rust source, and keeps every line and column in place.
// A string whose text is in `keep` stays, with its quotes.
export function rustCode(source, keep = []) {
  let code = "";
  let end = 0;
  token.lastIndex = 0;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    if (match[0] === "/*") token.lastIndex = commentEnd(source, token.lastIndex);
    const text = source.slice(match.index, token.lastIndex);
    code += source.slice(end, match.index);
    code += keep.includes(match[2] ?? match[3]) ? text : text.replace(/[^\n]/gu, " ");
    end = token.lastIndex;
  }
  return code + source.slice(end);
}
