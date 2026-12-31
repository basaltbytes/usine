// oxlint-disable usine/no-runtime-typeof -- This file is where values of untyped scripts arrive.
// Runs once in each script's engine, before `host.js`. Returns what makes `@usine/desktop/ui` from
// the nodes of the engine. `host` holds the functions of `api.rs`.
return (host, { check, callable, attempt, warn }) => {
  const engine = host.engineNodes;
  // The card that draws now, or whose row does.
  let card = null;
  // The app builds the rows on screen after the draw, so nothing notes what a row reads.
  let inRow = false;
  // The card with the draw that made the list whose row the app took last.
  let opened = null;

  // The values that the script threw since the card or the row began and hasn't caught, with their
  // places. There can be several, because a `finally` can throw and catch others while one is on its
  // way. See `thrown.rs`.
  const thrown = [];
  const MOST_THROWN = 100;
  const lastOf = (value) => thrown.findLastIndex((noted) => Object.is(noted.value, value));
  const noteThrown = (value) => {
    if (card) {
      if (thrown.length >= MOST_THROWN) thrown.shift();
      thrown.push({ value, stack: new Error("thrown").stack });
    }
    return value;
  };
  const noteCaught = (value) => {
    const at = lastOf(value);
    // The later ones ended before this one was caught.
    if (at >= 0) thrown.length = at;
  };
  // Turns a value whose stack names no place in the script into an error with its place.
  const errorOf = (value) => {
    const isError = value instanceof Error;
    if (isError && host.hasPlace(value.stack)) return value;
    const at = lastOf(value);
    if (isError && at < 0) return value;
    const shown = host.shown(value);
    const words = shown.trim() === "" ? "it threw an empty text" : shown;
    const error = new Error(words);
    error.stack = at < 0 ? words : words + thrown[at].stack.slice("Error: thrown".length);
    return error;
  };

  const warned = new Set();
  const warnOnce = (text) => {
    if (warned.has(text)) return;
    warned.add(text);
    warn(text);
  };

  const COLORS = new Set(["fill", "hover", "press", "border", "color", "hoverGroupColor"]);
  // Copies the fields of the contract, because the engine has more.
  const fieldsOf = (node, holder, given) => {
    if (!card) throw new Error("Use ui only while a card draws");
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
      fields[name] = name === "onPress" ? pressed(callable(value, `onPress of ui.${node}`)) : value;
    }
    return fields;
  };
  const pressed = (press) => {
    const { id, title } = card;
    return () => attempt(id, title, () => press());
  };

  const words = (node, value) => {
    if (typeof value === "string" || typeof value === "number") return String(value);
    throw new TypeError(`ui.${node} needs a text`);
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
  const childrenOf = (node, fields, given) => {
    if (given === undefined || given === null) return [];
    const children = Array.isArray(given) ? given : [given];
    const total = count(children);
    if (total > MOST_CHILDREN) {
      const name = fields.key === undefined ? `ui.${node}` : `ui.${node} "${fields.key}"`;
      const more = `has more than ${MOST_CHILDREN} children. Use ui.virtualList.`;
      warnOnce(`${name} in ${card.title} ${more}`);
    }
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

  const SCROLLS = ["h", "maxH", "grow"];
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
      host.rowsOf([...owner.views], [...owner.times]);
    }
    try {
      return notAsync(name, call());
    } catch (error) {
      host.rowFailed(owner.number, errorOf(error));
      noteCaught(error);
      return null;
    } finally {
      ({ card, inRow } = before);
      if (!card) thrown.length = 0;
      host.row(inRow ? card.number : null);
    }
  };

  const nodes = {
    row: container("row"),
    col: container("col"),
    box: container("box"),
    spacer: (given) => engine.spacer(boxFieldsOf("spacer", given)),
    text(content, given) {
      const fields = fieldsOf("text", "TextProps", given);
      return engine.text(words("text", content), styleOf(fields), fields);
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
      if (!card) throw new Error("Use ui only while a card draws");
      if (typeof version !== "string") callable(version, "The version of ui.each");
      const { data } = card;
      const versionOf = typeof version === "string" ? (item) => item[version] : version;
      return engine.each(items, key, (item, index) => [versionOf(item, index), data], draw);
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
      return engine.virtualList(fields);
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
  };

  return {
    nodes: Object.freeze(nodes),
    noteThrown,
    noteCaught,
    draws: () => card !== null,
    drawsRow: () => inRow,
    // Notes what the draw reads, because the rows of its lists can hold that.
    noteView: (view) => card?.views.add(view),
    noteTime(time) {
      if (!inRow) card?.times.add(time);
    },
    draw(drawn, call) {
      card = { ...drawn, views: new Set(), times: new Set() };
      try {
        return notAsync("draw", call());
      } catch (error) {
        throw errorOf(error);
      } finally {
        card = null;
        // The draw can have read more since a list asked for the key of a row.
        opened = null;
        thrown.length = 0;
      }
    },
  };
};
