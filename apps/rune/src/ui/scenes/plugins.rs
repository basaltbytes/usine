//! Scenes of the desktop app's scripts. The host runs them as it does the user's own.

use serde_json::json;
use usine_rune_core::plugins::{Place, PluginFiles, PluginSource, RawScript, ScriptFiles};

use super::desktop::SCENE_NOW_MS;
use super::{sample_run_summary, seed_ready_base};
use crate::state::{AppState, Route};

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
        "contract": "0.1",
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

pub(crate) fn scene_status_bar_script(state: &mut AppState) {
    seed(state, vec![user_script(INIT)], &[]);
}

pub(crate) fn scene_status_bar_script_hover(state: &mut AppState) {
    scene_status_bar_script(state);
    rune::scene_hover("status-user.failed");
}

pub(crate) fn scene_status_bar_script_error(state: &mut AppState) {
    seed(state, vec![user_script(THROWS)], &[]);
}

pub(crate) fn scene_desktop_plugins(state: &mut AppState) {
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

pub(crate) fn scene_desktop_plugins_detail(state: &mut AppState) {
    scene_desktop_plugins(state);
    state.desktop_plugins.detail = Some("builds".to_owned());
}

pub(crate) fn scene_desktop_plugins_detail_error(state: &mut AppState) {
    scene_desktop_plugins(state);
    state.desktop_plugins.detail = Some("deploys".to_owned());
}

pub(crate) fn scene_desktop_plugins_empty(state: &mut AppState) {
    seed(state, Vec::new(), &[]);
    state.desktop_plugins.dialog_open = true;
}

pub(crate) fn scene_account_menu(state: &mut AppState) {
    seed(state, Vec::new(), &[]);
    state.sidebar_ui.account_menu_open = true;
}
