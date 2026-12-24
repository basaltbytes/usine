//! The work of the script host at the start of each frame.

use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{Tx, WakeKey};
use rune_psychoscript::{Data, LogLevel};
use usine_rune_core::plugins::full_id;

use super::draw::{Drawn, decode};
use super::faults::describe;
use super::snapshots::View;
use super::{HostedScript, ScriptState};
use crate::state::AppState;
use crate::ui::shell;

const AGE_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_5347);

impl AppState {
    /// Starts the scripts that are ready, runs what is due in them, and has them draw the entries
    /// whose data changed. Returns whether something on screen can differ.
    pub(crate) fn poll_scripts(&mut self, now: f64, tx: &mut Tx) -> bool {
        if !self.is_scene_fixture {
            return self.poll_scripts_once(now, tx);
        }
        // A scene is one frame, so its scripts start and draw within it.
        let mut changed = false;
        self.desktop_plugins.shown = true;
        loop {
            self.desktop_plugins.started_at = None;
            changed |= self.poll_scripts_once(now, tx);
            let mut scripts = self.desktop_plugins.scripts.iter();
            if !scripts.any(|script| script.next.is_some()) {
                return changed;
            }
        }
    }

    fn poll_scripts_once(&mut self, now: f64, tx: &mut Tx) -> bool {
        let host = &mut self.desktop_plugins;
        if !host.shown {
            // The window shows before the first script starts.
            host.shown = true;
            if !host.scripts.is_empty() {
                tx.wake_after(Duration::ZERO);
                return false;
            }
        }
        if host.scripts.is_empty() {
            self.report_ids_once(tx);
            return false;
        }
        let ids = host.scripts.iter().map(|script| script.id().to_owned());
        let ids: Vec<String> = ids.collect();
        let mut changed = false;

        for (id, job, error) in host.take_built() {
            self.script_not_started(&id, &job, &error, tx);
            changed = true;
        }
        self.start_again(now, tx);
        changed |= self.start_next(now, tx);
        self.report_ids_once(tx);

        self.update_snapshots();
        for id in &ids {
            self.tell_script(id, tx);
            let running = self.desktop_plugins.get(id).and_then(HostedScript::running);
            let Some(engine) = running.map(|running| running.engine.clone()) else {
                continue;
            };
            match engine.poll(now, tx) {
                Ok(()) => self.serve_script(id, tx),
                Err(limit) => {
                    self.stop_script(id, limit, tx);
                    changed = true;
                }
            }
        }
        // A command that a script ran can have changed what another one reads.
        self.update_snapshots();
        for id in &ids {
            changed |= self.draw_script(id, tx);
        }
        self.wake_for_ages(tx);
        changed
    }

    /// Copies the app's data for the scripts, when it can have changed and one of them runs.
    pub(super) fn update_snapshots(&mut self) {
        let host = &mut self.desktop_plugins;
        let moved = host.route.as_ref() != Some(&self.route);
        let read = |script: &HostedScript| script.running().is_some() || script.next.is_some();
        if (!host.stale && !moved) || !host.scripts.iter().any(read) {
            return;
        }
        host.stale = false;
        host.route = Some(self.route.clone());
        let snapshots = host.snapshots.clone();
        snapshots.update(self);
    }

    /// Starts the scripts again whose pause after a stop is over.
    fn start_again(&mut self, now: f64, tx: &mut Tx) {
        let inline = self.is_scene_fixture;
        let host = &mut self.desktop_plugins;
        let mut due = Vec::new();
        for script in &host.scripts {
            let ScriptState::Stopped(stop) = &script.state else {
                continue;
            };
            match (stop.again_at, &script.files.code) {
                (Some(at), Ok(code)) if at <= now => {
                    due.push((script.id().to_owned(), code.clone()));
                }
                (Some(at), Ok(_)) => tx.wake_after(Duration::from_secs_f64(at - now)),
                _ => {}
            }
        }
        for (id, code) in due {
            host.begin(&id, code, false, inline);
        }
    }

    /// Starts one script that is ready. The others wait for the next frames.
    fn start_next(&mut self, now: f64, tx: &mut Tx) -> bool {
        let host = &self.desktop_plugins;
        let ready = |script: &&HostedScript| {
            script
                .next
                .as_ref()
                .is_some_and(|next| next.ready.is_some())
        };
        let mut ready = host.scripts.iter().filter(ready);
        let Some(id) = ready.next().map(|script| script.id().to_owned()) else {
            return false;
        };
        let more = ready.next().is_some();
        let free = host.started_at != Some(now);
        if free {
            self.desktop_plugins.started_at = Some(now);
            self.update_snapshots();
            self.start_script(&id, tx);
        }
        if more || !free {
            tx.wake_after(Duration::ZERO);
        }
        free
    }

    /// Calls the listeners of `id` for each view that changed since their last call.
    fn tell_script(&mut self, id: &str, tx: &mut Tx) {
        let snapshots = self.desktop_plugins.snapshots.clone();
        for view in View::ALL {
            let script = self.desktop_plugins.get_mut(id);
            let Some(ScriptState::Running(running)) = script.map(|script| &mut script.state) else {
                return;
            };
            let revision = snapshots.revision(view);
            let told = std::mem::replace(&mut running.told[view as usize], revision);
            let engine = running.engine.clone();
            if told == revision || !engine.shared().listens(view) {
                continue;
            }
            if let Err(limit) = engine.notify(view, tx) {
                return self.stop_script(id, limit, tx);
            }
            self.serve_script(id, tx);
        }
    }

    /// Has a script draw its entries that are on screen and can look different now. A plugin with
    /// an entry on screen starts.
    fn draw_script(&mut self, id: &str, tx: &mut Tx) -> bool {
        if !shell::shows_shell(self) {
            return false;
        }
        let entries = self.desktop_plugins.entry_names(id);
        let shows = |entry: &String| self.slots.status_bar.lists(&full_id(id, entry));
        let entries: Vec<String> = entries.into_iter().filter(shows).collect();
        let (dark, inline) = (self.theme.kit.dark, self.is_scene_fixture);
        let host = &mut self.desktop_plugins;
        let snapshots = host.snapshots.clone();
        let Some(script) = host.get_mut(id) else {
            return false;
        };
        if !entries.is_empty()
            && matches!(script.state, ScriptState::Waiting)
            && let Ok(code) = script.files.code.clone()
        {
            host.begin(id, code, false, inline);
            tx.wake_after(Duration::ZERO);
            return true;
        }

        let name = script.name().to_owned();
        let log = script.log.clone();
        let ScriptState::Running(running) = &mut script.state else {
            return false;
        };
        let engine = running.engine.clone();
        let before = running.drawn.len();
        running.drawn.retain(|(entry, _)| entries.contains(entry));
        let mut changed = running.drawn.len() != before;
        for entry in entries {
            let version = engine.version();
            let place = running.drawn.iter().position(|(drawn, _)| *drawn == entry);
            let fresh = place.map(|at| &running.drawn[at].1);
            if fresh.is_some_and(|drawn| !drawn.is_stale(version, dark, &snapshots)) {
                continue;
            }
            let (shown, reading) = match engine.show(&entry) {
                Ok(shown) => shown,
                Err(limit) => {
                    self.stop_script(id, limit, tx);
                    return true;
                }
            };
            let thrown = shown.map_err(|error| describe(&error, &running.code));
            let item = thrown.and_then(|data| {
                let decoded = read_item(&data, running.from_option);
                let decoded = decoded.map_err(|error| format!("{}: {error}", full_id(id, &entry)));
                let (item, unknown) = decoded.inspect_err(|error| {
                    log.borrow_mut().push(LogLevel::Error, error);
                })?;
                if !unknown.is_empty() {
                    let fields = unknown.join(", ");
                    let note = format!("{}: ignored {fields}", full_id(id, &entry));
                    log.borrow_mut().push_once(LogLevel::Warn, &note);
                }
                Ok(item)
            });
            if let Err(problem) = &item {
                tracing::warn!(plugin = %id, %name, %problem, "Entry of a script not drawn");
            }
            let views = reading.views.iter();
            let drawn = Drawn {
                item,
                version,
                dark,
                views: views
                    .map(|view| (*view, snapshots.revision(*view)))
                    .collect(),
                ages: reading.ages,
            };
            match place {
                Some(at) => running.drawn[at].1 = drawn,
                None => running.drawn.push((entry, drawn)),
            }
            changed = true;
        }
        // An entry can ask for something too, such as a toast.
        self.serve_script(id, tx);
        changed
    }

    /// Wakes the window when an age that an entry shows changes.
    fn wake_for_ages(&self, tx: &mut Tx) {
        let running = self.desktop_plugins.scripts.iter();
        let drawn = running
            .filter_map(HostedScript::running)
            .flat_map(|r| &r.drawn);
        let ages = drawn.flat_map(|(_, drawn)| &drawn.ages);
        let next = ages
            .filter_map(|(time, _)| next_age(time, Utc::now()))
            .min();
        match next.filter(|_| self.deterministic_now_ms.is_none()) {
            Some(secs) => tx.wake_after_key(AGE_WAKE, Duration::from_secs(secs)),
            None => tx.cancel_wake(AGE_WAKE),
        }
    }

    /// Names the IDs of `config.json` that nothing has, once every script had its chance.
    fn report_ids_once(&mut self, tx: &mut Tx) {
        let host = &mut self.desktop_plugins;
        let starts = |script: &HostedScript| {
            script.is_users() && matches!(script.state, ScriptState::Starting)
        };
        if host.loaded && !host.reported && !host.scripts.iter().any(starts) {
            host.reported = true;
            self.report_unknown_ids(tx);
        }
    }
}

type Item = (Option<crate::slots::StatusItem>, Vec<String>);

/// Reads an item. A plugin from `--plugin-dir` is being written, so an unknown field is an error.
fn read_item(data: &Data, strict: bool) -> Result<Item, String> {
    let decoded = decode(data)?;
    match decoded.unknown.first() {
        Some(field) if strict => Err(format!("there is no field {field}")),
        _ => Ok((decoded.item, decoded.unknown)),
    }
}

/// The seconds until [`relative_time`](crate::state::relative_time) says something else.
fn next_age(time: &str, now: DateTime<Utc>) -> Option<u64> {
    let time = DateTime::parse_from_rfc3339(time).ok()?;
    let age = now
        .signed_duration_since(time.with_timezone(&Utc))
        .num_seconds();
    let left = match age {
        ..45 => 45 - age,
        45..3600 => 60 - age % 60,
        _ => 3600 - age % 3600,
    };
    u64::try_from(left).ok()
}
