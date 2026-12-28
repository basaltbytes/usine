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
  // The app puts errors of the engine in other words, but not what the script writes.
  const printer =
    (print) =>
    (...args) => {
      host.prints(true);
      try {
        print(...args);
      } finally {
        host.prints(false);
      }
    };
  const printers = Object.entries(engine.console).map(([name, print]) => [name, printer(print)]);
  const globals = {
    console: Object.fromEntries(printers),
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
  const entries = new Map();
  // The chords in the order of the calls. A later one goes before an earlier one.
  const keys = [];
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
        if (host.draws()) throw new Error("show can't run a command. Give the item a command.");
        return host.run(id, target === undefined || target === null ? null : String(target));
      },
    }),
    data: Object.freeze({
      overview: () => host.view("overview"),
      projects: () => host.view("projects"),
      onChange(view, fn) {
        check("view", view);
        return listen(view, callable(fn, "data.onChange"));
      },
    }),
    toast(text, options) {
      const tone = options && options.tone;
      host.toast(String(text), tone ? check("tone", tone) : "neutral");
    },
    app: Object.freeze({
      route: () => host.view("route"),
      onRoute: (fn) => listen("route", callable(fn, "app.onRoute")),
      connection: () => host.view("connection"),
    }),
    format: Object.freeze({
      relativeTime: (time) => host.relativeTime(String(time)),
      duration: (milliseconds) => host.duration(Number(milliseconds)),
      number: (value) => host.number(Number(value)),
    }),
  };

  const init = {
    addCommand(command) {
      const { id, title, key, run } = command ?? {};
      check("id", id);
      if (typeof title !== "string" || title.trim() === "") {
        throw new TypeError(`The command ${id} needs a title`);
      }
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
      const { id, position, show } = entry ?? {};
      check("id", id);
      callable(show, `show of the entry ${id}`);
      if (position !== undefined && position !== null) check("position", position);
      if (!entries.has(id) && isFull(entries.size, MOST_ENTRIES, "status bar entries")) {
        return () => {};
      }
      const added = { id, position: position ?? null, show: () => entry.show() };
      entries.set(id, added);
      host.changed();
      return () => {
        if (entries.get(id) !== added) return;
        entries.delete(id);
        host.changed();
      };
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
  const refused = (names, message) => {
    const module = {};
    const refuse = () => {
      throw new Error(message);
    };
    for (const name of ["__esModule", "default", ...names]) {
      Object.defineProperty(module, name, { enumerable: true, get: refuse });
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
        add(id, () => handlers[id]());
      }
      for (const id of Object.keys(handlers)) {
        if (!ids.includes(id)) engine.console.warn(`The ${kind} ${id} isn't in plugin.json`);
      }
    };
    pair("command", declared.commands, plugin.commands, (id, run) => commands.set(id, { run }));
    pair("entry", declared.status_bar, plugin.slots?.status_bar, (id, show) =>
      entries.set(id, { show }),
    );
  };

  return {
    globals,
    modules: {
      "@usine/desktop": Object.freeze(desktop),
      "@usine/desktop/init": host.isUsers
        ? Object.freeze(init)
        : refused(Object.keys(init), "Declare it in plugin.json"),
      "@rune/ui": refused(
        [
          "h",
          "Fragment",
          "row",
          "col",
          "box",
          "spacer",
          "text",
          "rich",
          "virtualList",
          "each",
          "hex",
        ],
        "Use @usine/desktop",
      ),
      "@rune/signal": refused(["new"], "Use @usine/desktop"),
    },
    adopt,
    listed: () => ({
      commands: [...commands.values()].map(({ id, title }) => ({ id, title })),
      entries: [...entries.values()].map(({ id, position }) => ({ id, position })),
      keys: keys.map(({ chord, command }) => ({ chord, command })),
    }),
    // The title comes from the app, because the handler can change or remove its own command.
    run(id, title) {
      // What a script returns can call this again and again.
      let told = false;
      const failed = (error) => {
        if (told) return;
        told = true;
        host.failed(id, title, error);
      };
      try {
        const result = commands.get(id)?.run();
        if (result && typeof result.then === "function") result.then(undefined, failed);
      } catch (error) {
        failed(error);
      }
    },
    show: (id) => entries.get(id)?.show(),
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
