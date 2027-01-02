// oxlint-disable usine/no-runtime-typeof -- This file is where values of untyped scripts arrive.
// Runs once in each script's engine, before `host.js`. Returns what makes `@usine/desktop/ui` from
// the nodes of the engine. `host` holds the functions of `api.rs`.
return (host, { check, callable, attempt, stateOf, warn }) => {
  const engine = host.engineNodes;
  // A script can replace these later.
  const { isError } = Error;
  const { isFinite } = Number;
  const { toString: writeError } = Error.prototype;
  const { getOwnPropertyDescriptor, getPrototypeOf } = Object;
  // The card that draws now, or whose row does. A section of an inspector and a page count as cards.
  let card = null;
  // The app builds the rows on screen after the draw, so nothing notes what a row reads.
  let inRow = false;
  // The card with the draw that made the list whose row the app took last.
  let opened = null;

  // Without its words, the error card of a thrown empty text would say nothing.
  const errorOf = (value) =>
    typeof value === "string" && value.trim() === "" ? "it threw an empty text" : value;

  // A property as the engine reads it for a `stack`: it calls no getter, and takes one as undefined.
  const dataOf = (value, name) => {
    for (let holder = value; holder; holder = getPrototypeOf(holder)) {
      const property = getOwnPropertyDescriptor(holder, name);
      if (property) return property.value;
    }
  };
  const written = (name, message) => ({ name, message, toString: writeError }).toString();
  // The whole text that the engine writes before the frames in the `stack` of an `Error`, then the
  // text to show, which can come from getters. Empty for any other value.
  const textsOf = (value) => {
    if (!isError(value)) return [];
    const header = written(dataOf(value, "name"), dataOf(value, "message"));
    try {
      return [header, written(value.name, value.message)];
    } catch {
      return [header, header];
    }
  };

  const warned = new Set();
  const warnOnce = (text) => {
    if (warned.has(text)) return;
    warned.add(text);
    warn(text);
  };

  const ONLY_IN_DRAW = "Use ui only while a card, a section, or a page draws";
  const COLORS = new Set(["fill", "hover", "press", "border", "color", "hoverGroupColor"]);
  // Copies the fields of the contract, because the engine has more.
  const fieldsOf = (node, holder, given) => {
    if (!card) throw new Error(ONLY_IN_DRAW);
    if (given === undefined || given === null) return {};
    if (typeof given !== "object" || Array.isArray(given)) {
      throw new TypeError(`ui.${node}: its properties must be an object`);
    }
    const fields = {};
    for (const name of Object.keys(given)) {
      const value = given[name];
      if (value === undefined || value === null) continue;
      if (!host.props[holder].includes(name)) {
        const problem = `ui.${node} has no property ${name}`;
        if (host.isStrict) throw new TypeError(problem);
        warnOnce(problem);
        continue;
      }
      if (COLORS.has(name)) check("color", value);
      if (name === "role") check("role", value);
      const handles = HANDLERS[name];
      fields[name] = handles ? handles(callable(value, `${name} of ui.${node}`)) : value;
    }
    return fields;
  };
  // What the app calls for a handler of the script. A handler gets nothing from the event that the
  // contract doesn't have.
  const handler = (given) => (handle) => {
    const { id, title } = card;
    return (event) => attempt(id, title, () => handle(...given(event)));
  };
  const HANDLERS = { onPress: handler(() => []), onChange: handler(({ on }) => [on]) };

  const nameOf = (node, { key }) =>
    `${key === undefined ? `ui.${node}` : `ui.${node} "${key}"`} in ${card.title}`;
  const words = (node, value) => {
    if (typeof value === "string" || typeof value === "number") return String(value);
    throw new TypeError(`ui.${node} needs a text`);
  };
  // The words of a node that can take a whole file.
  const longWords = (node, fields, value) => {
    const text = words(node, value);
    // `length` counts some characters twice, such as an emoji, and none less than once.
    if (text.length <= host.mostCharacters) return text;
    const start = host.cut(text);
    if (start === null) return text;
    warnOnce(`${nameOf(node, fields)} has more than 200,000 characters. The rest doesn't show.`);
    return start;
  };
  const styleOf = (fields) => {
    const { style = "body-sm" } = fields;
    delete fields.style;
    return host.textStyles[check("style", style)];
  };

  const MOST_CHILDREN = 200;
  const count = (children) =>
    children.reduce((sum, child) => {
      if (Array.isArray(child)) return sum + count(child);
      return child === undefined || child === null || child === false ? sum : sum + 1;
    }, 0);
  const warnOfMany = (node, fields, total) => {
    if (total <= MOST_CHILDREN) return;
    const more = `has more than ${MOST_CHILDREN} children. Use ui.virtualList.`;
    warnOnce(`${nameOf(node, fields)} ${more}`);
  };
  const childrenOf = (node, fields, given) => {
    if (given === undefined || given === null) return [];
    const children = Array.isArray(given) ? given : [given];
    warnOfMany(node, fields, count(children));
    return children;
  };

  const boxFieldsOf = (node, given) => {
    const fields = fieldsOf(node, "BoxProps", given);
    // The engine leaves a container out of the order of Tab.
    if (fields.onPress) fields.focusable = true;
    return fields;
  };
  const container = (node) => (first, second) => {
    const [given, children] = Array.isArray(first) ? [null, first] : [first, second];
    const fields = boxFieldsOf(node, given);
    return engine[node](fields, childrenOf(node, fields, children));
  };
  // `lead` is what the node shows: its text, or the name of its icon.
  const control = (node, holder) => (lead, given, children) => {
    const fields = fieldsOf(node, holder, given);
    return engine[node](words(node, lead), fields, childrenOf(node, fields, children));
  };

  // The app scrolls what is in such a node when it has less height than it needs.
  const noteHeight = (fields) => {
    fields.hasHeight = fields.h !== undefined || fields.maxH !== undefined;
  };
  const document = (node, holder) => (content, given) => {
    const fields = fieldsOf(node, holder, given);
    noteHeight(fields);
    return engine[node](longWords(node, fields, content), fields);
  };
  // Every cell is one element, so that the app can tell them apart.
  const cellOf = (cell) => {
    const isText = typeof cell === "string" || typeof cell === "number";
    const shown = isText ? nodes.text(cell, { truncate: true, shrink: true, minW: 0 }) : cell;
    return engine.row({ align: "center" }, [shown]);
  };
  const cellsOf = (row, most) => {
    const { cells } = row;
    if (!Array.isArray(cells)) throw new TypeError("A row of ui.table needs a list of cells");
    if (cells.length > most) {
      const counts = `${cells.length} for ${most}`;
      throw new TypeError(`A row of ui.table has more cells than columns: ${counts}`);
    }
    return Array.from({ length: most }, (_, at) => cellOf(cells[at]));
  };

  const chart = (node, most) => (values, given) => {
    const fields = fieldsOf(node, "ChartProps", given);
    if (!Array.isArray(values)) throw new TypeError(`ui.${node} needs a list of numbers`);
    if (values.length > most) {
      throw new TypeError(`ui.${node} has more than ${most} values: ${values.length}`);
    }
    // `forEach` would leave out the holes of a list.
    for (let at = 0; at < values.length; at += 1) {
      if (!isFinite(values[at])) {
        throw new TypeError(`ui.${node}: values[${at}] must be a finite number`);
      }
    }
    // A chart without a value takes no room, whatever its size and margins.
    return engine[node](values.length === 0 ? { key: fields.key, values } : { ...fields, values });
  };
  // `name` is what the node calls its time. The app counts from it without the script.
  const clock = (node, holder, name) => (time, given) => {
    const fields = fieldsOf(node, holder, given);
    return engine[node]({ ...fields, [name]: time, place: `${card.number}/${fields.key ?? ""}` });
  };

  const SCROLLS = ["h", "maxH", "grow"];
  // A page that returns a list keeps its header in place: the app then scrolls the list, in the room
  // that is left. So the list itself has no height and doesn't scroll.
  const placed = (root) => {
    const list = card.lists.find(({ node }) => node === root);
    if (!list) return root;
    host.fillsPage();
    if (!list.fields.scrollY) return root;
    const fields = { ...list.fields, scrollY: false };
    for (const name of SCROLLS) delete fields[name];
    return engine.virtualList(fields);
  };
  const notAsync = (name, result) => {
    if (result instanceof Promise) throw new TypeError(`${name} can't be async`);
    return result;
  };
  const during = (owner, name, call) => {
    if (!host.hasTime()) return null;
    const before = { card, inRow };
    card = owner;
    inRow = true;
    host.row(owner.number);
    if (opened !== owner) {
      opened = owner;
      host.rowsOf([...owner.views], [...owner.times], [...owner.states]);
    }
    try {
      return notAsync(name, call());
    } catch (error) {
      const thrown = errorOf(error);
      host.rowFailed(owner.number, thrown, ...textsOf(thrown));
      return null;
    } finally {
      ({ card, inRow } = before);
      host.row(inRow ? card.number : null);
    }
  };

  // The engine throws an `Error` of its own, with the text of what a callback threw. This throws
  // what the callback did.
  const eachOf = (items, ...callbacks) => {
    let failure = null;
    const kept = callbacks.map((callback) => {
      if (typeof callback !== "function") return callback;
      return (item, index) => {
        try {
          return callback(item, index);
        } catch (error) {
          failure = { error };
          // Without the value itself, because the engine would read its `stack`, and a message that
          // the script changes later would no longer be the one in there.
          throw new Error("A callback of ui.each failed");
        }
      };
    });
    try {
      return engine.each(items, ...kept);
    } catch (error) {
      throw failure ? failure.error : error;
    }
  };

  const nodes = {
    row: container("row"),
    col: container("col"),
    box: container("box"),
    spacer: (given) => engine.spacer(boxFieldsOf("spacer", given)),
    text(content, given) {
      const fields = fieldsOf("text", "TextProps", given);
      return engine.text(longWords("text", fields, content), styleOf(fields), fields);
    },
    rich(parts, given) {
      const fields = fieldsOf("rich", "TextProps", given);
      if (!Array.isArray(parts)) throw new TypeError("ui.rich needs a list of parts");
      const items = parts.map((part) =>
        part !== null && typeof part === "object"
          ? { ...fieldsOf("rich", "RichPart", part), text: words("rich", part.text) }
          : words("rich", part),
      );
      return engine.rich(items, styleOf(fields), fields);
    },
    // The engine keeps an item while its version is the same, so new data has to change it. The
    // item can read data that its version leaves out, such as an age.
    each(items, key, version, draw) {
      if (!card) throw new Error(ONLY_IN_DRAW);
      if (typeof version !== "string") callable(version, "The version of ui.each");
      const { data } = card;
      const versionOf = typeof version === "string" ? (item) => item[version] : version;
      return eachOf(items, key, (item, index) => [versionOf(item, index), data], draw);
    },
    virtualList(given) {
      const fields = fieldsOf("virtualList", "ListProps", given);
      const owner = card;
      const { renderRow, rowKey, rowVersions, version } = fields;
      callable(renderRow, "renderRow of ui.virtualList");
      // A list without a height of its own moves with the page.
      fields.scrollY = SCROLLS.some((name) => fields[name] !== undefined);
      // The versions of the rows would have no effect beside one that changes with each draw.
      const own = version ?? (rowVersions ? 0 : owner.draws);
      fields.version = [own, owner.data];
      fields.renderRow = (index) => during(owner, "renderRow", () => renderRow(index));
      if (rowKey) {
        callable(rowKey, "rowKey of ui.virtualList");
        fields.rowKey = (index) => during(owner, "rowKey", () => rowKey(index));
      }
      const node = engine.virtualList(fields);
      if (owner.isPage && !inRow) owner.lists.push({ node, fields });
      return node;
    },
    icon: control("icon", "IconProps"),
    pill: control("pill", "PillProps"),
    status: control("status", "StatusProps"),
    heading: control("heading", "HeadingProps"),
    callout: control("callout", "CalloutProps"),
    empty: control("empty", "EmptyProps"),
    button: control("button", "ButtonProps"),
    iconButton: control("iconButton", "IconButtonProps"),
    link: control("link", "LinkProps"),
    table(given) {
      const { columns, rows, ...fields } = fieldsOf("table", "TableProps", given);
      if (!Array.isArray(columns) || columns.length === 0) {
        throw new TypeError("ui.table needs a list of columns");
      }
      if (!Array.isArray(rows)) throw new TypeError("ui.table needs a list of rows");
      warnOfMany("table", fields, rows.length);
      noteHeight(fields);
      fields.columns = columns.map((column) => {
        const own = fieldsOf("table", "TableColumn", column);
        if (typeof own.title !== "string") {
          throw new TypeError("ui.table needs a title for each column");
        }
        // The app reads NaN and Infinity as no number at all, but refuses a text.
        for (const name of ["w", "grow"]) {
          if (typeof own[name] === "number" && !isFinite(own[name])) {
            own[name] = String(own[name]);
          }
        }
        return own;
      });
      const lines = rows.map((row) => fieldsOf("table", "TableRow", row));
      fields.pressable = lines.map(({ onPress }) => onPress !== undefined);
      fields.onPress = ({ row }) => lines[row].onPress();
      // A card has the frame of a table already, and a page hasn't.
      fields.nested = !card.isPage;
      return engine.table(
        fields,
        lines.flatMap((row) => cellsOf(row, columns.length)),
      );
    },
    markdown: document("markdown", "MarkdownProps"),
    code: document("code", "CodeProps"),
    diff: document("diff", "DiffProps"),
    meter: (given) => engine.meter(fieldsOf("meter", "MeterProps", given)),
    sparkline: chart("sparkline", 500),
    bars: chart("bars", 100),
    elapsed: clock("elapsed", "ElapsedProps", "since"),
    relativeTime: clock("relativeTime", "RelativeTimeProps", "at"),
    switch(state, given) {
      const fields = fieldsOf("switch", "SwitchProps", given);
      const kept = stateOf(state);
      if (typeof kept?.initial !== "boolean") {
        throw new TypeError("ui.switch needs a state with true or false");
      }
      const { key, initial } = kept;
      return engine.switch({ ...fields, key, state: key, initial });
    },
  };

  return {
    nodes: Object.freeze(nodes),
    draws: () => card !== null,
    drawsRow: () => inRow,
    // Notes what the draw reads, because the rows of its lists can hold that.
    noteView: (view) => card?.views.add(view),
    noteState: (key) => card?.states.add(key),
    noteTime(time) {
      if (!inRow) card?.times.add(time);
    },
    draw(drawn, call) {
      card = { ...drawn, views: new Set(), times: new Set(), states: new Set(), lists: [] };
      try {
        return placed(notAsync("draw", call()));
      } catch (error) {
        const thrown = errorOf(error);
        host.drawFailed(thrown, ...textsOf(thrown));
        throw thrown;
      } finally {
        card = null;
        // The draw can have read more since a list asked for the key of a row.
        opened = null;
      }
    },
  };
};
