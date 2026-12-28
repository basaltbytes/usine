// oxlint-disable usine/no-runtime-typeof -- This file is where values of untyped scripts arrive.
// Runs once in each script's engine, before `host.js`. Returns what makes the `console` of the
// script. `host` holds the functions of `api.rs`, and `engine` is the console of the engine.
return (host, engine) => {
  const INDENT = "  ";
  // A script that never ends its groups would push its text out of the log.
  const MOST_INDENTS = 10;
  let groups = 0;
  const started = new Map();
  const counts = new Map();

  // The app puts errors of the engine in other words, but not what the script writes.
  const write = (level, text) => {
    const indent = INDENT.repeat(Math.min(groups, MOST_INDENTS));
    host.prints(true);
    try {
      engine[level](indent + text.replaceAll("\n", `\n${indent}`));
    } finally {
      host.prints(false);
    }
  };

  // Converting an object or a function can run code of the script, and a symbol throws.
  const number = (value) =>
    String(["object", "function", "symbol"].includes(typeof value) ? NaN : Number(value));

  // Puts the values that follow a text in place of its `%s`, `%d`, and `%o`.
  const words = ([first, ...rest]) => {
    if (typeof first !== "string") return [first, ...rest].map((it) => host.shown(it)).join(" ");
    const text = first.replace(/%[sdo]/g, (mark) => {
      if (rest.length === 0) return mark;
      const value = rest.shift();
      return mark === "%d" ? number(value) : host.shown(value);
    });
    return [text, ...rest.map((it) => host.shown(it))].join(" ");
  };
  const writer =
    (level) =>
    (...values) =>
      write(level, values.length === 0 ? "" : words(values));

  const hasFields = (value) =>
    typeof value === "object" && value !== null && Object.keys(value).length > 0;
  const oneLine = (text) => text.replace(/\s+/g, " ");
  const cell = (value) => oneLine(host.shown(value));
  // A getter is code of the script, so it doesn't run and shows the way the log shows it.
  const valueOf = (object, name) => {
    const field = Object.getOwnPropertyDescriptor(object, name);
    return Object.hasOwn(field, "value") ? field.value : "[Getter]";
  };

  return {
    log: writer("log"),
    info: writer("info"),
    debug: writer("debug"),
    warn: writer("warn"),
    error: writer("error"),
    dir: (value) => write("log", host.shown(value)),
    trace(...values) {
      const [, ...frames] = new Error("trace").stack.split("\n");
      const title = values.length === 0 ? "Trace" : `Trace: ${words(values)}`;
      write("log", [title, ...frames].join("\n"));
    },
    assert(condition, ...values) {
      if (condition) return;
      write(
        "error",
        values.length === 0 ? "Assertion failed" : `Assertion failed: ${words(values)}`,
      );
    },
    count(label = "default") {
      const count = (counts.get(`${label}`) ?? 0) + 1;
      counts.set(`${label}`, count);
      write("log", `${label}: ${count}`);
    },
    time(label = "default") {
      if (started.has(`${label}`)) return write("warn", `The timer ${label} runs already`);
      started.set(`${label}`, Date.now());
    },
    timeEnd(label = "default") {
      const start = started.get(`${label}`);
      if (start === undefined) return write("warn", `There is no timer ${label}`);
      started.delete(`${label}`);
      write("log", `${label}: ${Date.now() - start} ms`);
    },
    group(...values) {
      if (values.length > 0) write("log", words(values));
      groups += 1;
    },
    groupEnd() {
      groups = Math.max(groups - 1, 0);
    },
    // A row for each entry of `data`, and a column for each field of the rows.
    table(data, columns) {
      if (!hasFields(data)) return write("log", host.shown(data));
      const rows = Object.keys(data).map((index) => [index, valueOf(data, index)]);
      const fields = rows.flatMap(([, row]) => (hasFields(row) ? Object.keys(row) : []));
      const names = (columns ?? [...new Set(fields)]).map(String);
      const last = rows.every(([, row]) => hasFields(row)) ? [] : ["Values"];
      const lines = [["(index)", ...names.map(oneLine), ...last]];
      for (const [index, row] of rows) {
        const cells = names.map((name) =>
          hasFields(row) && Object.hasOwn(row, name) ? cell(valueOf(row, name)) : "",
        );
        lines.push([
          oneLine(index),
          ...cells,
          ...last.map(() => (hasFields(row) ? "" : cell(row))),
        ]);
      }
      const widths = lines[0].map((_, at) =>
        lines.reduce((width, line) => Math.max(width, line[at].length), 0),
      );
      const aligned = lines.map((line) =>
        line
          .map((text, at) => text.padEnd(widths[at]))
          .join("  ")
          .trimEnd(),
      );
      write("log", aligned.join("\n"));
    },
  };
};
