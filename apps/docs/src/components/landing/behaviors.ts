// The interactions of the landing page. `init` wires them under `root` and returns their teardown.

const number = (value: string | undefined, fallback: number) =>
  value === undefined || value === "" ? fallback : Number(value);

const elapsed = (seconds: number) =>
  seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;

/** Returns `target` when it is an element, the only kind of event target the page listens on. */
const elementOf = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : null;

export const init = (root: HTMLElement): (() => void) => {
  const abort = new AbortController();
  const { signal } = abort;
  const timers = new Set<number>();
  const later = (run: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      run();
    }, ms);
    timers.add(id);
    return id;
  };
  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    selector: string,
    handle: (target: HTMLElement, event: HTMLElementEventMap[K]) => void,
  ) =>
    root.addEventListener(
      type,
      (event) => {
        const target = elementOf(event.target)?.closest<HTMLElement>(selector);
        if (target && root.contains(target)) handle(target, event);
      },
      { signal },
    );

  // Copy buttons confirm for 1.5 s.
  on("click", "[data-copy]", (button) => {
    void navigator.clipboard?.writeText(button.dataset.copy ?? "").catch(() => undefined);
    const label = button.querySelector("[data-copy-label]");
    button.setAttribute("data-copied", "");
    if (label) label.textContent = "Copied";
    later(() => {
      button.removeAttribute("data-copied");
      if (label) label.textContent = "Copy";
    }, 1500);
  });

  // Tabs: a [data-tab] selects the [data-panel] of the same name in its closest [data-tabs].
  const selectTab = (group: HTMLElement, name: string) => {
    const own = (selector: string) =>
      [...group.querySelectorAll<HTMLElement>(selector)].filter(
        (el) => el.closest("[data-tabs]") === group,
      );
    for (const tab of own("[data-tab]")) {
      const active = tab.dataset.tab === name;
      if (tab.getAttribute("role") === "tab") tab.setAttribute("aria-selected", String(active));
      else if (tab.hasAttribute("data-nav")) {
        if (active) tab.setAttribute("aria-current", "page");
        else tab.removeAttribute("aria-current");
      }
    }
    for (const panel of own("[data-panel]")) panel.hidden = panel.dataset.panel !== name;
    for (const text of own("[data-tab-text]")) text.hidden = text.dataset.tabText !== name;
    group.dataset.value = name;
  };
  on("click", "[data-tab]", (tab) => {
    const group = tab.closest<HTMLElement>("[data-tabs]");
    if (group) selectTab(group, tab.dataset.tab ?? "");
  });

  // Stories: [data-story] holds a stage; [data-from], [data-until] and [data-not] show by stage.
  for (const story of root.querySelectorAll<HTMLElement>("[data-story]")) {
    const waits: Record<string, number> = JSON.parse(story.dataset.auto ?? "{}");
    let pending: number | undefined;
    const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
    const show = (stage: number) => {
      const before = document.activeElement;
      const replaying = story.dataset.stage !== undefined && motion.matches;
      story.dataset.stage = String(stage);
      for (const el of story.querySelectorAll<HTMLElement>("[data-from],[data-until],[data-not]")) {
        const inRange =
          number(el.dataset.from, -Infinity) <= stage &&
          stage <= number(el.dataset.until, Infinity);
        const excluded = (el.dataset.not ?? "").split(" ").includes(String(stage));
        const visible = inRange && !excluded;
        if (el.hidden === visible) {
          el.hidden = !visible;
          for (const tick of el.querySelectorAll<HTMLElement>("[data-tick]"))
            tick.dataset.tick = "0";
          // A run that the story adds arrives; one shown by opening its tab doesn't.
          if (visible && replaying && el.classList.contains("u-run")) {
            el.animate(
              [
                { opacity: 0, transform: "translateY(6px)" },
                { opacity: 1, transform: "none" },
              ],
              { duration: 240, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
            );
          }
        }
      }
      for (const tab of story.querySelectorAll<HTMLElement>(`[data-select-at="${stage}"]`)) {
        const group = tab.closest<HTMLElement>("[data-tabs]");
        if (group) selectTab(group, tab.dataset.tab ?? "");
      }
      // Keep keyboard focus in the story when the control that was pressed disappears.
      if (before instanceof HTMLElement && story.contains(before) && before.closest("[hidden]")) {
        story.querySelector<HTMLElement>("[data-story-note]")?.focus({ preventScroll: true });
      }
    };
    const apply = (stage: number) => {
      // A stage change moves the story card between lanes; the first render and reduced motion don't.
      const moves = story.dataset.stage !== undefined && motion.matches && !document.hidden;
      if (moves && "startViewTransition" in document)
        document.startViewTransition(() => show(stage));
      else show(stage);
      if (pending !== undefined) window.clearTimeout(pending);
      const wait = waits[String(stage)];
      pending = wait === undefined ? undefined : later(() => apply(stage + 1), wait);
    };
    story.addEventListener(
      "click",
      (event) => {
        const control = elementOf(event.target)?.closest<HTMLElement>("[data-go]");
        if (control && control.closest("[data-story]") === story) apply(Number(control.dataset.go));
      },
      { signal },
    );
    apply(number(story.dataset.story, 0));
  }

  // Running clocks count up while they are shown.
  const clock = window.setInterval(() => {
    if (document.hidden) return;
    for (const tick of root.querySelectorAll<HTMLElement>("[data-tick]")) {
      if (tick.closest("[hidden]")) continue;
      const next = Number(tick.dataset.tick) + 1;
      tick.dataset.tick = String(next);
      tick.textContent = elapsed(next);
    }
  }, 1000);

  // Flow view: a loop lights its own labels and lines, as the app does.
  const trace = (flow: HTMLElement, name: string | null) => {
    for (const el of flow.querySelectorAll<HTMLElement | SVGElement>("[data-in]")) {
      el.classList.toggle(
        "is-dim",
        name !== null && !(el.dataset.in ?? "").split(" ").includes(name),
      );
    }
    for (const head of flow.querySelectorAll<HTMLElement>("button[data-trace]")) {
      head.setAttribute("aria-pressed", String(head.dataset.trace === name));
    }
  };
  on("pointerover", "[data-trace]", (head, event) => {
    if (event.pointerType !== "mouse") return;
    const flow = head.closest<HTMLElement>("[data-flow]");
    if (flow && flow.dataset.pinned === undefined) trace(flow, head.dataset.trace ?? null);
  });
  on("pointerout", "[data-trace]", (head, event) => {
    if (event.pointerType !== "mouse") return;
    const flow = head.closest<HTMLElement>("[data-flow]");
    if (flow && flow.dataset.pinned === undefined) trace(flow, null);
  });
  on("click", "[data-trace]", (head) => {
    const flow = head.closest<HTMLElement>("[data-flow]");
    if (!flow) return;
    const name = flow.dataset.pinned === head.dataset.trace ? null : (head.dataset.trace ?? null);
    if (name === null) delete flow.dataset.pinned;
    else flow.dataset.pinned = name;
    trace(flow, name);
  });

  // Loop file: a block of the file and the part of the Flow node it defines light together.
  const light = (scope: HTMLElement, part: string | null) => {
    scope.classList.toggle("has-lit", part !== null);
    for (const el of scope.querySelectorAll<HTMLElement>("[data-part]")) {
      el.classList.toggle("is-lit", el.dataset.part === part);
    }
  };
  const linked = (el: HTMLElement) => el.closest<HTMLElement>("[data-link]");
  on("pointerover", "[data-link] [data-part]", (el, event) => {
    const scope = linked(el);
    if (scope && event.pointerType === "mouse") light(scope, el.dataset.part ?? null);
  });
  on("pointerout", "[data-link] [data-part]", (el, event) => {
    const scope = linked(el);
    if (!scope || event.pointerType !== "mouse") return;
    const next = elementOf(event.relatedTarget)?.closest<HTMLElement>("[data-part]");
    if (next?.dataset.part !== el.dataset.part) light(scope, scope.dataset.pinned ?? null);
  });
  on("focusin", "[data-link] [data-part]", (el) => {
    const scope = linked(el);
    if (scope) light(scope, el.dataset.part ?? null);
  });
  on("focusout", "[data-link] [data-part]", (el) => {
    const scope = linked(el);
    if (scope) light(scope, scope.dataset.pinned ?? null);
  });
  on("click", "[data-link] [data-part]", (el) => {
    const scope = linked(el);
    if (!scope) return;
    if (scope.dataset.pinned === el.dataset.part) delete scope.dataset.pinned;
    else scope.dataset.pinned = el.dataset.part;
    light(scope, scope.dataset.pinned ?? null);
  });

  // Walkthrough code: plain file, changed lines, or diff.
  on("click", "[data-mode-set]", (button) => {
    const file = button.closest<HTMLElement>("[data-mode]");
    if (!file) return;
    file.dataset.mode = button.dataset.modeSet;
    for (const other of file.querySelectorAll<HTMLElement>("[data-mode-set]")) {
      other.setAttribute("aria-pressed", String(other === button));
    }
  });

  // Walkthrough: pick a section, mark it reviewed, go to the next unreviewed one.
  for (const wt of root.querySelectorAll<HTMLElement>("[data-wt]")) {
    const items = [...wt.querySelectorAll<HTMLElement>("[data-wt-section]")];
    const total = items.length;
    const open = (id: string) => {
      for (const item of items) {
        if (item.dataset.wtSection === id) item.setAttribute("aria-current", "true");
        else item.removeAttribute("aria-current");
      }
      for (const panel of wt.querySelectorAll<HTMLElement>("[data-wt-panel]")) {
        panel.hidden = panel.dataset.wtPanel !== id;
      }
    };
    const refresh = () => {
      const done = items.filter((item) => item.hasAttribute("data-reviewed")).length;
      const count = wt.querySelector("[data-wt-count]");
      if (count) count.textContent = String(done);
      wt.querySelector<HTMLElement>("[data-wt-bar]")?.style.setProperty(
        "transform",
        `scaleX(${done / total})`,
      );
      const next = wt.querySelector<HTMLButtonElement>("[data-wt-next]");
      if (next) next.disabled = done === total;
      for (const panel of wt.querySelectorAll<HTMLElement>("[data-wt-panel]")) {
        const item = items.find((entry) => entry.dataset.wtSection === panel.dataset.wtPanel);
        const reviewed = item?.hasAttribute("data-reviewed") ?? false;
        panel.querySelector("[data-wt-mark]")?.setAttribute("aria-pressed", String(reviewed));
        const label = panel.querySelector("[data-wt-mark-label]");
        if (label) label.textContent = reviewed ? "Reviewed" : "Mark reviewed";
      }
    };
    wt.addEventListener(
      "click",
      (event) => {
        const target = elementOf(event.target);
        if (target === null) return;
        const item = target.closest<HTMLElement>("[data-wt-section]");
        if (item) return open(item.dataset.wtSection ?? "");
        if (target.closest("[data-wt-mark]")) {
          const id = target.closest<HTMLElement>("[data-wt-panel]")?.dataset.wtPanel;
          items.find((entry) => entry.dataset.wtSection === id)?.toggleAttribute("data-reviewed");
          return refresh();
        }
        if (target.closest("[data-wt-next]")) {
          const current = items.findIndex((entry) => entry.hasAttribute("aria-current"));
          const order = [...items.slice(current + 1), ...items.slice(0, current + 1)];
          const next = order.find((entry) => !entry.hasAttribute("data-reviewed"));
          if (next) open(next.dataset.wtSection ?? "");
        }
      },
      { signal },
    );
    refresh();
  }

  // Workers: a preflight runs, then reports.
  on("click", "[data-preflight]", (button) => {
    const cell = button.closest("td");
    const state = cell?.querySelector("[data-preflight-state]");
    const time = cell?.querySelector("[data-preflight-time]");
    const dot = cell?.querySelector<HTMLElement>("[data-preflight-dot]");
    if (!state || !time || !dot || !(button instanceof HTMLButtonElement)) return;
    button.disabled = true;
    dot.dataset.state = "running";
    state.textContent = "Checking";
    time.textContent = "";
    later(() => {
      button.disabled = false;
      dot.dataset.state = "done";
      state.textContent = "Passed";
      time.textContent = "just now";
    }, 1800);
  });

  return () => {
    abort.abort();
    window.clearInterval(clock);
    for (const id of timers) window.clearTimeout(id);
  };
};
