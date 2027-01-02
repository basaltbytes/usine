// oxlint-disable usine/no-runtime-typeof -- This file is where values of untyped scripts arrive.
// Runs once in each script's engine, before the script. `host` holds the functions of `api.rs`.
// Returns the modules that a script can import, and the calls that the app makes into a script.
return (host) => {
  const check = (kind, value) => {
    const problem = host.problem(kind, value);
    if (problem) throw new TypeError(problem);
    return value;
  };
  const callable = (fn, name) => {
    if (typeof fn !== "function") throw new TypeError(`${name} needs a function`);
    return fn;
  };
  const without = (list, item) => {
    const place = list.indexOf(item);
    if (place >= 0) list.splice(place, 1);
    return place >= 0;
  };

  // RUNE-PIN: each callback of one poll has a time limit of its own, so many timers together can
  // hold a frame. These replace the engine's timers. The app also limits what one poll uses.
  const SHORTEST = 50;
  const MOST = 100;
  const timers = new Map();
  let lastTimer = 0;
  // A cancelled task doesn't tell that its timers ended, so each one counts until it is due.
  const track = (milliseconds) => {
    if (timers.size >= MOST) {
      const now = Date.now() - 1000;
      for (const [id, due] of timers) if (due < now) timers.delete(id);
    }
    if (timers.size >= MOST) throw new Error(`A script has at most ${MOST} timers`);
    lastTimer += 1;
    timers.set(lastTimer, Date.now() + milliseconds);
    return lastTimer;
  };
  // The engine takes a delay over this one as zero.
  const LONGEST = 2_147_483_647;
  const delayFor = (milliseconds) =>
    Math.min(milliseconds > SHORTEST ? Number(milliseconds) : SHORTEST, LONGEST);
  const engine = { setTimeout, clearTimeout, setInterval, clearInterval, task, console };
  const engineTimeout = AbortSignal.timeout;
  const counted = new Map();
  const forget = (id) => {
    timers.delete(counted.get(id));
    counted.delete(id);
  };
  const globals = {
    console: host.makeConsole(host, engine.console),
    setTimeout(fn, milliseconds, ...args) {
      callable(fn, "setTimeout");
      const delay = delayFor(milliseconds);
      const timer = track(delay);
      const id = engine.setTimeout(() => {
        forget(id);
        fn(...args);
      }, delay);
      counted.set(id, timer);
      return id;
    },
    setInterval(fn, milliseconds, ...args) {
      callable(fn, "setInterval");
      const timer = track(Infinity);
      const id = engine.setInterval(fn, delayFor(milliseconds), ...args);
      counted.set(id, timer);
      return id;
    },
    clearTimeout(id) {
      forget(id);
      engine.clearTimeout(id);
    },
    clearInterval(id) {
      forget(id);
      engine.clearInterval(id);
    },
    task: Object.freeze({
      get signal() {
        return engine.task.signal;
      },
      spawn: engine.task.spawn,
      cancel: engine.task.cancel,
      defer: (fn, ...args) => globals.task.delay(0, fn, ...args),
      delay(seconds, fn, ...args) {
        callable(fn, "task.delay");
        const delay = delayFor(seconds * 1000);
        const timer = track(delay);
        const handle = engine.task.delay(delay / 1000, () => {
          timers.delete(timer);
          return fn(...args);
        });
        const { cancel } = handle;
        handle.cancel = () => {
          timers.delete(timer);
          cancel();
        };
        return handle;
      },
      wait(seconds) {
        const delay = delayFor(seconds * 1000);
        const timer = track(delay);
        return engine.task.wait(delay / 1000).then((waited) => {
          timers.delete(timer);
          return waited;
        });
      },
    }),
  };
  AbortSignal.timeout = (milliseconds) => {
    const delay = delayFor(milliseconds);
    track(delay);
    return engineTimeout(delay);
  };

  // The engine writes dates in UTC without its `locale` feature, whose data adds 6 MB to the app.
  const digits = (value, count) => String(value).padStart(count, "0");
  const dayOf = (date) =>
    [digits(date.getFullYear(), 4), digits(date.getMonth() + 1, 2), digits(date.getDate(), 2)].join(
      "-",
    );
  const clockOf = (date) =>
    [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((part) => digits(part, 2))
      .join(":");
  const local = (write) =>
    function () {
      return Number.isNaN(this.getTime()) ? "Invalid Date" : write(this);
    };
  Date.prototype.toLocaleDateString = local(dayOf);
  Date.prototype.toLocaleTimeString = local(clockOf);
  Date.prototype.toLocaleString = local((date) => `${dayOf(date)} ${clockOf(date)}`);

  // What the script registered, by ID.
  const commands = new Map();
  // The places of the window that take entries, and the words of their errors.
  const place = (handler, one, many) => ({ added: new Map(), handler, one, many });
  const slots = {
    status_bar: place("show", "entry", "status bar entries"),
    sidebar: place("show", "section", "sidebar sections"),
    "inspector.agent": place("draw", "agent section", "sections in the inspector of an agent"),
    "inspector.worker": place("draw", "worker section", "sections in the inspector of a worker"),
    overview: place("draw", "card", "cards"),
    // No slot of the contract: `addPage` and `pages` of a plugin fill it.
    page: place("draw", "page", "pages"),
  };
  const isText = (value) => typeof value === "string" && value.trim() !== "";
  // The chords in the order of the calls. A later one goes before an earlier one.
  const keys = [];
  // Runs code of the script for a command or a control. `title` names it in the toast about an error.
  const attempt = (id, title, run) => {
    // What a script returns can call this again and again.
    let told = false;
    const failed = (error) => {
      if (told) return;
      told = true;
      host.failed(id, title, error);
    };
    try {
      const result = run();
      if (result && typeof result.then === "function") result.then(undefined, failed);
    } catch (error) {
      failed(error);
    }
  };
  // The states of this run, by key and by the object that the script has.
  const states = new Map();
  const kept = new Map();
  const ui = host.makeUi(host, {
    check,
    callable,
    attempt,
    stateOf: (state) => kept.get(state),
    warn: engine.console.warn,
  });
  const read = (view) => {
    if (ui.drawsRow()) throw new Error("Read data before the list");
    ui.noteView(view);
    return host.view(view);
  };

  const keeps = (key, initial) => {
    const type = typeof initial;
    const start = host.beginState(key, initial);
    const state = Object.freeze({
      get value() {
        if (ui.drawsRow()) throw new Error("Read the state before the list");
        ui.noteState(key);
        return host.readState(key) ?? start;
      },
      set value(value) {
        // What reads the value draws again, and so would set it in every frame.
        if (ui.draws()) throw new Error("draw can't change a state. Change it in a handler.");
        if (host.draws()) throw new Error("show can't change a state. Change it in a command.");
        if (typeof value !== type) {
          const needed = type === "string" ? "a text" : "true or false";
          throw new TypeError(`state "${key}" needs ${needed}`);
        }
        host.setState(key, value);
      },
    });
    kept.set(state, { key, initial: start });
    return state;
  };

  // The window waits while the app registers these.
  const roomFor = (count, what) => {
    if (count >= MOST) throw new Error(`A script has at most ${MOST} ${what}`);
  };
  // The app calls these within a frame. One too many is left out, and the script goes on, while an
  // error would end its start.
  const isFull = (count, most, what) => {
    if (count < most) return false;
    engine.console.warn(`Left out: a script has at most ${most} ${what}`);
    return true;
  };
  const MOST_ENTRIES = 32;
  // A section of an inspector and a page count as cards. A card that takes the ID of another one gets
  // a number of its own, and so none of its rows.
  let lastCard = 0;
  // Adds `own` to a place of the window, and returns what removes it again.
  const put = ({ added, handler, many }, own) => {
    const { id } = own;
    if (!added.has(id) && isFull(added.size, MOST_ENTRIES, many)) return () => {};
    if (handler === "draw") {
      lastCard += 1;
      own.number = lastCard;
    }
    added.set(id, own);
    host.changed();
    return () => {
      if (added.get(id) !== own) return;
      added.delete(id);
      host.changed();
    };
  };
  const MOST_LISTENERS = 64;
  const listeners = { overview: new Map(), projects: new Map(), route: new Map() };
  let lastListener = 0;

  const listen = (view, fn) => {
    const count = Object.values(listeners).reduce((sum, { size }) => sum + size, 0);
    if (isFull(count, MOST_LISTENERS, "listeners")) return () => {};
    lastListener += 1;
    const id = lastListener;
    listeners[view].set(id, fn);
    host.listens(view, id);
    return () => {
      if (listeners[view].delete(id)) host.ignores(view, id);
    };
  };

  // Only such an object has its fields as entries. A list has numbers as names, and a Map has none.
  const isRecord = (value) =>
    value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  // `host.fetch` resolves also for an error, because the app can't reject with its code.
  const answered = ({ wasSent, code, message, status, headers, text }) => {
    if (wasSent) host.received();
    if (code) throw Object.assign(new Error(message), { name: "HttpError", code });
    const ok = status >= 200 && status <= 299;
    return { status, ok, headers, text, json: () => JSON.parse(text) };
  };

  const desktop = {
    definePlugin(plugin) {
      if (!plugin || typeof plugin !== "object")
        throw new TypeError("definePlugin needs an object");
      return plugin;
    },
    commands: Object.freeze({
      run(id, target) {
        if (typeof id !== "string") throw new TypeError("commands.run needs the ID of a command");
        // Its answer would have the entry draw again, and so run the command in every frame.
        if (ui.draws()) throw new Error("draw can't run a command. Run it in onPress.");
        if (host.draws()) throw new Error("show can't run a command. Give the item a command.");
        return host.run(id, target === undefined || target === null ? null : String(target));
      },
    }),
    data: Object.freeze({
      overview: () => read("overview"),
      projects: () => read("projects"),
      onChange(view, fn) {
        check("view", view);
        return listen(view, callable(fn, "data.onChange"));
      },
    }),
    http: Object.freeze({
      fetch(url, options = {}) {
        // Its answer would have the function draw again, and so send the request again.
        if (ui.draws())
          throw new Error("draw can't send a request. Send it from a timer or onPress.");
        if (host.draws())
          throw new Error("show can't send a request. Send it from a timer or a command.");
        // The app refuses a null here, as it refuses one that the script gave.
        if (!isRecord(options)) return host.fetch(url, null).then(answered);
        const { method = "GET", headers = {}, body } = options;
        const pairs = isRecord(headers) ? Object.entries(headers).flat() : null;
        return host.fetch(url, [method, pairs, body]).then(answered);
      },
    }),
    state(key, initial) {
      check("state", key);
      if (typeof initial !== "string" && typeof initial !== "boolean") {
        throw new TypeError(`state "${key}" needs a text, true, or false`);
      }
      const known = states.get(key);
      if (known) {
        if (typeof kept.get(known).initial === typeof initial) return known;
        throw new TypeError(`state "${key}" has another type already`);
      }
      if (states.size >= host.mostStates) {
        throw new Error(`A script has at most ${host.number(host.mostStates)} states`);
      }
      const state = keeps(key, initial);
      states.set(key, state);
      return state;
    },
    toast(text, options) {
      const tone = options && options.tone;
      host.toast(String(text), tone ? check("tone", tone) : "neutral");
    },
    app: Object.freeze({
      route: () => read("route"),
      onRoute: (fn) => listen("route", callable(fn, "app.onRoute")),
      connection: () => read("connection"),
    }),
    format: Object.freeze({
      relativeTime(time) {
        const written = String(time);
        ui.noteTime(written);
        return host.relativeTime(written);
      },
      duration: (milliseconds) => host.duration(Number(milliseconds)),
      number: (value) => host.number(Number(value)),
    }),
  };

  const init = {
    addCommand(command) {
      const { id, title, key, run } = command ?? {};
      check("id", id);
      if (!isText(title)) throw new TypeError(`The command ${id} needs a title`);
      callable(run, `run of the command ${id}`);
      const chord = key === undefined || key === null ? null : check("chord", key);
      const old = commands.get(id);
      if (!old) roomFor(commands.size, "commands");
      if (chord !== null && !old?.binding) roomFor(keys.length, "keys");
      if (old) without(keys, old.binding);
      const added = { id, title, run: () => command.run(), binding: null };
      if (chord !== null) {
        added.binding = { chord, command: `user.${id}` };
        keys.push(added.binding);
      }
      commands.set(id, added);
      host.changed();
      return () => {
        if (commands.get(id) !== added) return;
        commands.delete(id);
        without(keys, added.binding);
        host.changed();
      };
    },
    addEntry(slot, entry) {
      check("slot", slot);
      const { id, position, title } = entry ?? {};
      check("id", id);
      const { one, handler } = slots[slot];
      if (slot !== "status_bar" && !isText(title)) {
        throw new TypeError(`The ${one} ${id} needs a title`);
      }
      callable(entry[handler], `${handler} of the ${one} ${id}`);
      if (position !== undefined && position !== null) check("position", position);
      return put(slots[slot], {
        id,
        title,
        position: position ?? null,
        [handler]: (...args) => entry[handler](...args),
      });
    },
    addPage(page) {
      const { id, title, icon, draw } = page ?? {};
      check("id", id);
      if (!isText(title)) throw new TypeError(`The page ${id} needs a title`);
      check("icon", icon);
      callable(draw, `draw of the page ${id}`);
      return put(slots.page, { id, title, icon, position: null, draw: () => page.draw() });
    },
    bindKey(chord, command) {
      check("chord", chord);
      if (command !== null) check("command", command);
      roomFor(keys.length, "keys");
      const binding = { chord, command };
      keys.push(binding);
      host.changed();
      return () => {
        if (without(keys, binding)) host.changed();
      };
    },
  };

  // An import of such a module throws at its first use, whatever it takes from the module.
  const refused = (names, message, enumerable = true) => {
    const module = {};
    const refuse = () => {
      throw new Error(message);
    };
    for (const name of ["__esModule", "default", ...names]) {
      Object.defineProperty(module, name, { enumerable, get: refuse });
    }
    return module;
  };

  // Pairs the IDs of `plugin.json` with the handlers of the script.
  const adopt = (file, declared, module) => {
    const plugin = module && module.__esModule ? module.default : module;
    if (!plugin || typeof plugin !== "object") {
      throw new Error(`${file} doesn't export what definePlugin returns`);
    }
    const pair = (kind, ids, given, add) => {
      const handlers = given ?? {};
      for (const id of ids) {
        // Every object inherits functions, such as `constructor`, that are no handlers.
        const handler = Object.hasOwn(handlers, id) ? handlers[id] : undefined;
        if (typeof handler !== "function") {
          throw new Error(`${file} has no handler for the ${kind} ${id}`);
        }
        add(id, (...args) => handlers[id](...args));
      }
      for (const id of Object.keys(handlers)) {
        if (!ids.includes(id)) engine.console.warn(`The ${kind} ${id} isn't in plugin.json`);
      }
    };
    pair("command", declared.commands, plugin.commands, (id, run) => commands.set(id, { run }));
    for (const [slot, { added, one, handler }] of Object.entries(slots)) {
      const given = slot === "page" ? plugin.pages : plugin.slots?.[slot];
      pair(one, declared.slots[slot], given, (id, fn) => added.set(id, { [handler]: fn }));
    }
  };

  // The engine reads each node of this module once, when it starts, for the tags of JSX. A script
  // that imports the module gets the error.
  const engineModule = refused(["h", "Fragment", "each", "hex"], "Use @usine/desktop/ui", false);
  for (const [name, node] of Object.entries(ui.nodes)) {
    if (name === "each") continue;
    let isRead = false;
    Object.defineProperty(engineModule, name, {
      enumerable: true,
      get() {
        if (isRead) throw new Error("Use @usine/desktop/ui");
        isRead = true;
        return node;
      },
    });
  }

  return {
    globals,
    modules: {
      "@usine/desktop": Object.freeze(desktop),
      "@usine/desktop/ui": ui.nodes,
      "@usine/desktop/init": host.isUsers
        ? Object.freeze(init)
        : refused(Object.keys(init), "Declare it in plugin.json"),
      "@rune/ui": engineModule,
      "@rune/signal": refused(["new"], "Use @usine/desktop"),
    },
    adopt,
    listed: () => ({
      commands: [...commands.values()].map(({ id, title }) => ({ id, title })),
      entries: [...slots.status_bar.added.values()].map(({ id, position }) => ({ id, position })),
      sections: [...slots.sidebar.added.values()].map(({ id, title, position }) => ({
        id,
        title,
        position,
      })),
      cards: Object.entries(slots)
        .filter(([, { handler }]) => handler === "draw")
        .flatMap(([slot, { added }]) =>
          [...added.values()].map(({ id, title, icon, position, number }) => ({
            slot,
            id,
            title,
            icon,
            position,
            number,
          })),
        ),
      keys: keys.map(({ chord, command }) => ({ chord, command })),
    }),
    // The title comes from the app, because the handler can change or remove its own command.
    run: (id, title) => attempt(id, title, () => commands.get(id)?.run()),
    show: (slot, id) => slots[slot].added.get(id)?.show(),
    // `draws` changes with each draw, and `data` with one that has other data. `shown` is what the
    // page on screen shows. It is `null` on Overview and on a page of a script, whose functions get no
    // argument. The engine comes first with a value that the contract doesn't have.
    draw: (_engine, slot, id, title, number, draws, data, shown) =>
      ui.draw({ id, title, number, draws, data, isPage: slot === "page" }, () => {
        const card = slots[slot].added.get(id);
        return shown === null ? card?.draw() : card?.draw(shown);
      }),
    // One listener at a time, because each can change what the next one reads.
    notify(view, id) {
      const fn = listeners[view].get(id);
      if (!fn) return;
      try {
        const result = view === "route" ? fn(host.view(view)) : fn();
        if (result && typeof result.then === "function")
          result.then(undefined, engine.console.error);
      } catch (error) {
        engine.console.error(error);
      }
    },
  };
};
