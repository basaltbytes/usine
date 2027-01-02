//! Scenes of the desktop app's scripts. The host runs them as it does the user's own.

use std::collections::BTreeMap;

use chrono::DateTime;
use rune::TextEdit;
use serde_json::json;
use usine_rune_core::plugins::{
    HttpError, HttpErrorCode, NotCreated, Place, PluginFiles, PluginResponse, PluginSource,
    RawScript, ScriptFiles, contract,
};

use super::desktop::SCENE_NOW_MS;
use super::{full, sample_run_summary, seed_ready_base, sidebar};
use crate::state::{AppState, Route};
use crate::ui::desktop_plugins::create::{Form, Step};

/// An entry between **running** and **needs you**.
const INIT: &str = r#"
import { addCommand, addEntry, bindKey } from "@usine/desktop/init";
import { commands, data } from "@usine/desktop";

addCommand({
  id: "failed",
  title: "Show failed runs",
  key: "mod+shift+u",
  run: () => commands.run("nav.overview"),
});

addEntry("status_bar", {
  id: "failed",
  position: 25,
  show: () => {
    const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
    return failed.length === 0
      ? null
      : { text: `${failed.length} failed`, dot: true, tone: "bad", command: "user.failed" };
  },
});

bindKey("mod+u", "user.failed");
"#;

const THROWS: &str = r#"
import { addEntry } from "@usine/desktop/init";

addEntry("status_bar", {
  id: "failed",
  position: 25,
  show: () => ({ text: `${total} failed` }),
});
"#;

const BUILDS: &str = r#"
import { commands, data, definePlugin } from "@usine/desktop";

console.log("Watching the builds of acme/core");
for (let tries = 0; tries < 3; tries += 1) {
  console.warn("The build server didn't answer, so the entry shows the runs of the instance");
}

export default definePlugin({
  commands: {
    open: () => commands.run("nav.overview"),
    slots: () => commands.run("nav.workers"),
  },
  slots: {
    status_bar: {
      running: () => ({ text: `${data.overview()?.running.length ?? 0} building`, icon: "chart" }),
    },
  },
});
"#;

pub(crate) fn user_script(code: &str) -> ScriptFiles {
    script(Place::User, &[("init.js", code)])
}

/// A plugin with the declarations of `contributes`.
pub(crate) fn plugin(
    id: &str,
    name: &str,
    contributes: serde_json::Value,
    code: &str,
) -> ScriptFiles {
    let manifest = json!({
        "id": id,
        "name": name,
        "version": "0.1.0",
        "contract": contract::VERSION,
        "contributes": contributes,
    });
    plugin_from(PluginSource::Installed, id, &manifest, code)
}

/// A plugin in the folder `folder`, whatever its manifest holds.
pub(crate) fn plugin_from(
    source: PluginSource,
    folder: &str,
    manifest: &serde_json::Value,
    code: &str,
) -> ScriptFiles {
    let folder = folder.to_owned();
    let manifest = manifest.to_string();
    let files = [("plugin.json", manifest.as_str()), ("init.js", code)];
    script(Place::Plugin { folder, source }, &files)
}

/// Checks `files` as the app checks what it read from disk.
pub(crate) fn script(place: Place, files: &[(&str, &str)]) -> ScriptFiles {
    let files = files
        .iter()
        .map(|(path, text)| ((*path).to_owned(), text.trim_start().to_owned()));
    let raw = RawScript {
        place,
        files: Ok(files.collect()),
        notes: Vec::new(),
    };
    raw.check()
}

/// Every script of the app, as the first read reports them.
pub(crate) fn all(scripts: Vec<ScriptFiles>, off: &[&str]) -> PluginFiles {
    PluginFiles {
        scripts,
        complete: true,
        disabled: Some(off.iter().map(|id| (*id).to_owned()).collect()),
        ..PluginFiles::default()
    }
}

fn seed(state: &mut AppState, scripts: Vec<ScriptFiles>, off: &[&str]) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.desk_loaded = true;
    if let Some(outcome) = state.desk.last_outcomes.first().cloned() {
        for id in ["run-131", "run-134"] {
            let mut failed = outcome.clone();
            failed.run = sample_run_summary(id, "core/implement", "Failed");
            state.desk.last_outcomes.push(failed);
        }
    }
    state.take_plugin_files(all(scripts, off));
}

pub(crate) fn status_bar(state: &mut AppState) {
    seed(state, vec![user_script(INIT)], &[]);
}

pub(crate) fn status_bar_hover(state: &mut AppState) {
    status_bar(state);
    rune::scene_hover("status-user.failed");
}

pub(crate) fn status_bar_error(state: &mut AppState) {
    seed(state, vec![user_script(THROWS)], &[]);
}

/// An instance whose name leaves no room for all the entries of the app, and a script that fails.
pub(crate) fn status_bar_long_instance(state: &mut AppState) {
    status_bar_error(state);
    let host = "usine-production-01.us-east-1.platform.developer-experience.internal.engineering.example.com";
    state.server.remote_origin = Some(host.to_owned());
}

/// A card between **Running** and the sections below it.
const RELEASES: &str = r#"
import { commands, data, definePlugin, format } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const line = (run) =>
  ui.row({ align: "center", gap: 12, px: 12, py: 12, hover: "hover-subtle" }, [
    ui.icon("git-branch"),
    ui.text(run.item?.title ?? run.loop, { grow: 1, truncate: true }),
    ui.pill(run.repository, { code: true }),
    ui.text(format.relativeTime(run.startedAt), { style: "mono-sm", color: "text-secondary" }),
    ui.status(run.state),
  ]);

export default definePlugin({
  slots: {
    overview: {
      releases: () => {
        const runs = data.overview()?.recentRuns ?? [];
        const failed = runs.filter((run) => run.state === "failed").length;
        return ui.col({ gap: 12 }, [
          ui.row({ align: "center", gap: 8 }, [
            ui.text("Version 4.2 goes out on Thursday.", { grow: 1 }),
            ui.pill(`${failed} failed`, { tone: "bad" }),
            ui.pill("Staging", { tone: "good", icon: "check" }),
            ui.button("Show board", {
              key: "show-board",
              icon: "board",
              size: "small",
              onPress: () => commands.run("nav.board"),
            }),
          ]),
          ui.col({ mx: -16, mb: -16 }, ui.each(runs, "id", "state", line)),
        ]);
      },
    },
  },
});
"#;

fn seed_card(state: &mut AppState, code: &str) {
    let card = json!({ "id": "releases", "title": "Next release", "position": 45 });
    let contributes = json!({ "slots": { "overview": [card] } });
    let scripts = vec![plugin("releases", "Releases", contributes, code)];
    seed(state, scripts, &[]);
    // Without **Needs attention**, a small window has room for the card.
    let sections = ["running", "releases.releases", "stalled", "recent-runs"];
    state.slots.set_layout(&json!({ "overview": sections }));
}

pub(crate) fn card(state: &mut AppState) {
    seed_card(state, RELEASES);
}

pub(crate) fn card_hover(state: &mut AppState) {
    card(state);
    rune::scene_hover("show-board");
}

pub(crate) fn card_error(state: &mut AppState) {
    seed_card(
        state,
        &RELEASES.replace("runs.filter((run)", "builds.filter((run)"),
    );
}

pub(crate) fn card_loading(state: &mut AppState) {
    card(state);
    state.desktop_plugins.hold_starts();
}

/// A card with the builds of another service.
const REQUEST: &str = r#"
import { addEntry } from "@usine/desktop/init";
import { format, http } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

let builds = [];
http.fetch("https://ci.example.com/api/builds").then((answer) => {
  builds = answer.json();
});

addEntry("overview", {
  id: "builds",
  title: "Builds of acme/core",
  position: 45,
  draw: () =>
    ui.col({ mx: -16, my: -16 }, ui.each(builds, "id", "state", (build) =>
      ui.row({ align: "center", gap: 12, px: 12, py: 12, hover: "hover-subtle" }, [
        ui.icon("git-branch"),
        ui.text(build.branch, { grow: 1, truncate: true }),
        ui.pill(`#${build.id}`, { code: true }),
        ui.text(format.duration(build.ms), { style: "mono-sm", color: "text-secondary" }),
        ui.status(build.state),
      ]),
    )),
});
"#;

/// The answer of the build server.
const ANSWER: &str = r#"[
  { "id": 4127, "branch": "main", "state": "running", "ms": 84000 },
  { "id": 4126, "branch": "rename-the-columns-of-the-table-that-holds-the-runs-of-each-loop-and-worker", "state": "failed", "ms": 312000 },
  { "id": 4125, "branch": "fix-login", "state": "succeeded", "ms": 268000 }
]"#;

pub(crate) fn card_request(state: &mut AppState) {
    state.desktop_plugins.answer_with(|_| {
        Ok(PluginResponse {
            status: 200,
            headers: BTreeMap::new(),
            text: ANSWER.to_owned(),
        })
    });
    seed(state, vec![user_script(REQUEST)], &[]);
    let sections = ["running", "user.builds", "stalled", "recent-runs"];
    state.slots.set_layout(&json!({ "overview": sections }));
}

/// A section between **Running** and **Conversations**.
const RELEASE: &str = r#"
import { data, definePlugin } from "@usine/desktop";

export default definePlugin({
  slots: {
    sidebar: {
      release: () => {
        const overview = data.overview();
        return {
          items: [
            { label: "Release notes", icon: "book", detail: "Draft" },
            { label: "Attention before 4.2", icon: "alert", count: overview?.needs.length, command: "nav.overview" },
            { label: "Board of Core", icon: "board", count: 12, command: "nav.board", target: "core" },
            { label: "Runs on staging since the last release", icon: "history", count: 1280, command: "nav.tasks", target: "core" },
            { label: "Workers", icon: "server", detail: "2 of 3 online", command: "nav.workers" },
          ],
        };
      },
    },
  },
});
"#;

pub(crate) fn section(state: &mut AppState) {
    sidebar::tree(state);
    state.desk_loaded = true;
    let section = json!({ "id": "release", "title": "Release 4.2", "position": 45 });
    let contributes = json!({ "slots": { "sidebar": [section] } });
    let scripts = vec![plugin("shipping", "Shipping", contributes, RELEASE)];
    state.take_plugin_files(all(scripts, &[]));
}

pub(crate) fn section_folded(state: &mut AppState) {
    section(state);
    state.set_sidebar_open("shipping.release", false);
}

/// A section between **Used by** and **History** of an agent, and one between **Harness logins** and
/// **History** of a worker.
const RECORD: &str = r#"
import { commands, data, definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const line = (run) =>
  ui.row({ align: "center", gap: 8, h: 28 }, [
    ui.icon("play"),
    ui.text(run.item?.title ?? run.loop, {
      style: "ui",
      color: "text-secondary",
      grow: 1,
      truncate: true,
    }),
    ui.status(run.state),
  ]);

const fact = (label, value) =>
  ui.row({ align: "center", gap: 16, py: 5 }, [
    ui.text(label, { style: "small", color: "text-muted" }),
    ui.spacer(),
    value,
  ]);

export default definePlugin({
  slots: {
    "inspector.agent": {
      runs: ({ agent }) => {
        const recent = data.overview()?.recentRuns ?? [];
        const runs = recent.filter((run) => run.agent === agent.id);
        return ui.col({ gap: 8 }, [
          ui.col(ui.each(runs, "id", "state", line)),
          ui.row([
            ui.button("Open Overview", {
              key: "open-overview",
              icon: "overview",
              size: "small",
              onPress: () => commands.run("nav.overview"),
            }),
          ]),
        ]);
      },
    },
    "inspector.worker": {
      load: ({ worker }) => {
        const found = data.overview()?.workers.find(({ name }) => name === worker.id);
        if (!found) return null;
        const { used, capacity } = found;
        return ui.col({ gap: 4 }, [
          fact("Slots in use", ui.text(`${used} of ${capacity}`, { style: "tabular-sm" })),
          fact("Load", ui.pill(`${Math.round((used / capacity) * 100)}%`, { tone: "good" })),
        ]);
      },
    },
  },
});
"#;

fn seed_record(state: &mut AppState, code: &str) {
    state.desk_loaded = true;
    let runs = json!({ "id": "runs", "title": "Track record" });
    let load = json!({ "id": "load", "title": "Load" });
    let slots = json!({ "inspector.agent": [runs], "inspector.worker": [load] });
    let contributes = json!({ "slots": slots });
    let scripts = vec![plugin("reports", "Reports", contributes, code)];
    state.take_plugin_files(all(scripts, &[]));
    // Without the forms above them, a small window has room for the sections.
    let agent = ["used-by", "reports.runs", "history", "delete"];
    let worker = ["logins", "reports.load", "history", "delete"];
    let layout = json!({ "inspector.agent": agent, "inspector.worker": worker });
    state.slots.set_layout(&layout);
}

pub(crate) fn agent_section(state: &mut AppState) {
    full::scene_agent_detail(state);
    seed_record(state, RECORD);
}

pub(crate) fn agent_section_error(state: &mut AppState) {
    full::scene_agent_detail(state);
    seed_record(state, &RECORD.replace("recent.filter(", "history.filter("));
}

pub(crate) fn worker_section(state: &mut AppState) {
    full::scene_worker_detail(state);
    if let Some(worker) = state.desk.workers.first_mut() {
        worker.name = "eu-hetzner-1".to_owned();
        (worker.slots.leased, worker.slots.capacity) = (2, 6);
    }
    seed_record(state, RECORD);
}

/// A page with a list that is longer than the window.
const HISTORY: &str = r#"
import { data, definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const states = ["succeeded", "failed", "running", "canceled"];

const line = (run, at) =>
  ui.row({ align: "center", gap: 12, h: 52, px: 12, hover: "hover-subtle" }, [
    ui.icon("git-branch"),
    ui.col({ grow: 1, minW: 0 }, [
      ui.text(run.item?.title ?? run.loop, { style: "ui-medium", truncate: true }),
      ui.text(`Build ${400 - at}`, { style: "small", color: "text-muted" }),
    ]),
    ui.pill(run.repository, { code: true }),
    ui.status(states[at % states.length]),
  ]);

export default definePlugin({
  pages: {
    builds: () => {
      const runs = data.overview()?.recentRuns ?? [];
      return ui.virtualList({
        count: 400,
        estimatedRowHeight: 52,
        renderRow: (at) => line(runs[at % runs.length], at),
      });
    },
  },
});
"#;

fn seed_page(state: &mut AppState, code: &str, off: &[&str]) {
    let page = json!({ "id": "builds", "title": "Build history", "icon": "history" });
    let contributes = json!({ "pages": [page] });
    let scripts = vec![plugin("ci-builds", "CI builds", contributes, code)];
    seed(state, scripts, off);
    if let Ok(id) = "ci-builds.builds".parse() {
        state.route = Route::PluginPage { id };
    }
}

pub(crate) fn page(state: &mut AppState) {
    seed_page(state, HISTORY, &[]);
}

pub(crate) fn page_loading(state: &mut AppState) {
    page(state);
    state.desktop_plugins.hold_starts();
}

pub(crate) fn page_error(state: &mut AppState) {
    seed_page(state, &HISTORY.replace("count: 400", "count: total"), &[]);
}

pub(crate) fn page_missing(state: &mut AppState) {
    seed_page(state, HISTORY, &["ci-builds"]);
}

/// The palette lists the page of the plugin.
pub(crate) fn page_palette(state: &mut AppState) {
    page(state);
    state.palette_open = true;
    state.palette_query = TextEdit::new("b");
    state.palette_query.focused = true;
}

/// Every node of `@usine/desktop/ui`, so that a new one shows beside the others.
const NODES: &str = r###"
import { data, definePlugin, state } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const report = `## Report

The run changed **two files** and left the [pull request](https://github.com/acme/core/pull/482) open.

- \`limits.rs\` cuts a long text
- The <b>log</b> names the node

1. Run the checks
2. Merge

\`\`\`sh
cargo nextest run
\`\`\``;

const source = `/// The number of slots that are free.
pub fn free(worker: &Worker) -> usize {
    let used = worker.used; // never above the capacity
    worker.capacity.saturating_sub(used)
}`;

const patch = `diff --git a/src/limits.rs b/src/limits.rs
--- a/src/limits.rs
+++ b/src/limits.rs
@@ -8,4 +8,5 @@ impl Limits {
     pub fn cut(&self, text: &str) -> String {
-        text.to_owned()
+        let most = self.characters;
+        text.chars().take(most).collect()
     }
 }`;

const nothing = () => {};
const part = (title, children) => ui.col({ gap: 12 }, [ui.heading(title), ...children]);
const line = (run) => ui.text(run.item?.title ?? run.loop, { truncate: true });

const small = () => {
  const runs = data.overview()?.recentRuns ?? [];
  return ui.col({ gap: 24, grow: 1, minW: 320 }, [
    part("Markdown", [ui.markdown(report)]),
    part("Labels", [
      ui.row({ align: "center", gap: 8, wrap: true }, [
        ui.icon("git-branch", { label: "Branch" }),
        ui.pill("Staging", { tone: "good", icon: "check" }),
        ui.pill("acme/core", { code: true }),
        ui.status("running"),
      ]),
      ui.row({ gap: 8 }, [
        ui.text("Text"),
        ui.spacer(),
        ui.rich(["Text with a ", { text: "bold part", bold: true }]),
      ]),
      ui.box({ pad: 12, radius: 6, border: "border-subtle" }, [ui.text("Box")]),
      ui.callout("The build server didn't answer.", { title: "Callout", tone: "attention" }),
      ui.empty("No builds"),
    ]),
    part("Controls", [
      ui.row({ align: "center", gap: 8, wrap: true }, [
        ui.button("Button", { variant: "primary", onPress: nothing }),
        ui.button("Button", { icon: "play", onPress: nothing }),
        ui.iconButton("refresh", { label: "Refresh", onPress: nothing }),
        ui.link("Link", { href: "https://docs.usine.dev" }),
      ]),
    ]),
    part("Lists", [
      ui.col({ gap: 4 }, ui.each(runs, "id", "state", line)),
      ui.virtualList({
        count: 40,
        maxH: 72,
        estimatedRowHeight: 24,
        renderRow: (at) => ui.text(`Row ${at + 1} of a virtual list`, { h: 24 }),
      }),
    ]),
  ]);
};

const now = Date.parse("2026-12-10T18:00:00Z");
const ago = (minutes) => now - minutes * 60_000;
const load = [3, 5, 4, 8, 6, 9, 7, 12, 10, 14, 11, 16];
const fact = (label, node) =>
  ui.row({ align: "center", gap: 12 }, [
    ui.text(label, { color: "text-muted", w: 128 }),
    node,
  ]);

const workers = [
  ["eu-hetzner-1", 2, 6],
  ["a-worker-with-a-name-that-needs-more-room-than-its-column-has", 12, 24],
  ["local", 0, 2],
];

const large = () =>
  ui.col({ gap: 24, grow: 2, minW: 320 }, [
    part("Form", [
      ui.row({ align: "center", gap: 24, wrap: true }, [
        ui.switch(state("notify", true), { label: "Notify me" }),
        ui.switch(state("only-failed", false), { label: "Only failed" }),
        ui.switch(state("read-only", true), { label: "Read-only", disabled: true }),
      ]),
    ]),
    part("Table", [
      ui.table({
        key: "workers",
        columns: [
          { title: "Worker", grow: 1, w: 120 },
          { title: "State", w: 96, align: "center" },
          { title: "Slots", w: 64, align: "end" },
        ],
        rows: workers.map(([name, used, capacity]) => ({
          cells: [
            name,
            used === 0 ? ui.pill("Idle") : ui.pill("Busy", { tone: "waiting" }),
            `${used} / ${capacity}`,
          ],
          onPress: nothing,
        })),
      }),
    ]),
    part("Charts", [
      fact("2 of 6 slots", ui.meter({ value: 2, max: 6, label: "2 of 6 slots" })),
      fact("No slot in use", ui.meter({ value: 0, max: 4 })),
      fact("30 of 40 slots", ui.meter({ value: 30, max: 40 })),
      fact("Runs", ui.sparkline(load, { label: "Runs for each hour" })),
      fact("Failed runs", ui.sparkline([2, 2], { color: "run-failed" })),
      fact("Tokens", ui.bars(load, { label: "Tokens for each hour" })),
      ui.bars(load, { color: "chart-series-2", w: "full", h: 64 }),
    ]),
    part("Times", [
      fact("Started", ui.relativeTime(ago(5))),
      fact("Running for", ui.elapsed(ago(0.7))),
      fact("Took", ui.elapsed(ago(90), { until: ago(26) })),
    ]),
    part("Diff", [ui.diff(patch)]),
    part("Code", [ui.code(source, { language: "rust" }), ui.code("Plain text\nin two lines")]),
  ]);

export default definePlugin({
  pages: {
    nodes: () => ui.row({ gap: 32, wrap: true, align: "start" }, [large(), small()]),
  },
});
"###;

pub(crate) fn nodes(state: &mut AppState) {
    let page = json!({ "id": "nodes", "title": "Nodes", "icon": "book" });
    let contributes = json!({ "pages": [page] });
    let scripts = vec![plugin("gallery", "Gallery", contributes, NODES)];
    if let Some(now) = DateTime::from_timestamp_millis(SCENE_NOW_MS) {
        state.desktop_plugins.stop_clock(now);
    }
    seed(state, scripts, &[]);
    if let Ok(id) = "gallery.nodes".parse() {
        state.route = Route::PluginPage { id };
    }
}

/// Fourteen entries, of which a narrow window has no room for the last ones. The first one also has
/// no room for its meter.
pub(crate) fn status_bar_many(state: &mut AppState) {
    let entries = "import { addEntry } from \"@usine/desktop/init\";
for (let n = 1; n <= 14; n += 1) {
  const meter = n === 1 ? { used: 12, capacity: 24 } : undefined;
  addEntry(\"status_bar\", { id: `n${n}`, position: 51, show: () => ({ text: `Entry number ${n}`, meter }) });
}";
    seed(state, vec![user_script(entries)], &[]);
}

/// The key of **Show running builds** toggles the sidebar, and the log has a long line.
pub(crate) fn dialog_detail_used_key(state: &mut AppState) {
    let builds = json!({
        "commands": [
            { "id": "open", "title": "Show running builds", "key": "mod+shift+b" },
            { "id": "slots", "title": "Show free workers", "key": "mod+shift+y" },
        ],
        "slots": { "status_bar": [{ "id": "running", "position": 45 }] },
    });
    let answer = "%7B%22state%22%3A%22running%22%7D".repeat(6);
    let log = format!("console.log(\"https://builds.example.com/?answer={answer}\");");
    let code = format!("{BUILDS}{log}");
    seed(state, vec![plugin("builds", "Builds", builds, &code)], &[]);
    state.desktop_plugins.dialog_open = true;
    state.desktop_plugins.detail = Some("builds".to_owned());
}

pub(crate) fn dialog(state: &mut AppState) {
    let builds = json!({
        "commands": [
            { "id": "open", "title": "Show running builds", "key": "mod+shift+b" },
            { "id": "slots", "title": "Show free workers" },
        ],
        "slots": { "status_bar": [{ "id": "running", "position": 45 }] },
    });
    let clock = json!({ "slots": { "status_bar": [{ "id": "time" }] } });
    let deploys = json!({
        "commands": [{ "id": "open", "title": "Show deploys", "key": "mod+shift+y" }],
        "slots": { "status_bar": [{ "id": "last", "position": 50 }] },
    });
    let failing = "const deploys = [];\nconst last = deploys[0];\n\nconsole.log(latest.name);\n";
    let scripts = vec![
        user_script(INIT),
        plugin("builds", "Builds", builds, BUILDS),
        plugin("clock", "Clock", clock, "export default {};"),
        plugin("deploys", "Deploys", deploys, failing),
    ];
    seed(state, scripts, &["clock"]);
    let keymap = json!({ "mod+shift+e": "builds.open", "mod+shift+b": null });
    drop(state.commands.set_keymap(&keymap));
    state.desktop_plugins.dialog_open = true;
}

pub(crate) fn dialog_detail(state: &mut AppState) {
    dialog(state);
    state.desktop_plugins.detail = Some("builds".to_owned());
}

pub(crate) fn dialog_detail_error(state: &mut AppState) {
    dialog(state);
    state.desktop_plugins.detail = Some("deploys".to_owned());
}

/// The log has an address without encryption, a service that doesn't answer, and a loop of requests.
pub(crate) fn dialog_detail_requests(state: &mut AppState) {
    let requests = r#"
import { http } from "@usine/desktop";

const read = (url) => http.fetch(url).catch(() => {});
read("http://ci.example.com/api/builds");
for (let tries = 0; tries < 61; tries += 1) read("https://ci.example.com/api/builds");
"#;
    state.desktop_plugins.answer_with(|request| {
        let (code, message) = match request.url().scheme() {
            "http" => (
                HttpErrorCode::NotSecure,
                "http isn't allowed for ci.example.com. Use https.",
            ),
            _ => (
                HttpErrorCode::Timeout,
                "No answer from ci.example.com in 15 seconds",
            ),
        };
        let message = message.to_owned();
        Err(HttpError { code, message })
    });
    let code = format!("{INIT}{requests}");
    seed(state, vec![user_script(&code)], &[]);
    state.desktop_plugins.dialog_open = true;
    state.desktop_plugins.detail = Some("user".to_owned());
}

pub(crate) fn dialog_empty(state: &mut AppState) {
    seed(state, Vec::new(), &[]);
    state.desktop_plugins.dialog_open = true;
}

/// The dialog with a name, as the user has typed it.
pub(crate) fn new_plugin(state: &mut AppState) {
    seed(state, Vec::new(), &[]);
    let name = TextEdit::new("CI builds");
    let step = Step::Asks;
    state.desktop_plugins.new_plugin = Some(Form { name, step });
}

pub(crate) fn new_plugin_exists(state: &mut AppState) {
    new_plugin(state);
    if let Some(form) = &mut state.desktop_plugins.new_plugin {
        form.step = Step::Refused("ci-builds".to_owned(), NotCreated::Exists);
    }
}

pub(crate) fn account_menu(state: &mut AppState) {
    seed(state, Vec::new(), &[]);
    state.sidebar_ui.account_menu_open = true;
}
