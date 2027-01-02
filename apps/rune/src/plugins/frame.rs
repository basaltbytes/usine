//! The work of the script host at the start of each frame.

use std::collections::BTreeSet;
use std::rc::Rc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{Tx, WakeKey};
use rune_psychoscript::{Data, LogLevel};

use super::draw::{Basis, Decoded, Drawn, Shows, Status};
use super::engine::{Cause, Compiler, Engine};
use super::faults::{Limit, describe};
use super::nodes::card_clocks;
use super::register::EntryNames;
use super::sections::Section;
use super::snapshots::View;
use super::version::UnknownFields;
use super::{AfterStop, HostedScript, ScriptState, Spent};
use crate::state::AppState;
use crate::ui::shell;

const AGE_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_5347);
/// One timer for all clocks in the cards of scripts.
const CLOCK_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_5343);

impl AppState {
    /// Starts the scripts that are ready, runs what is due in them, and has them draw the entries
    /// whose data changed. Returns whether something on screen can differ.
    pub(crate) fn poll_scripts(&mut self, now: f64, tx: &mut Tx) -> bool {
        if !self.is_scene_fixture || matches!(self.desktop_plugins.compiler, Compiler::Held) {
            return self.poll_scripts_once(now, tx);
        }
        // A scene is one frame, so its scripts start and draw within it.
        let mut changed = false;
        self.desktop_plugins.shown = true;
        loop {
            self.desktop_plugins.started_at = None;
            changed |= self.poll_scripts_once(now, tx);
            let waits = |script: &HostedScript| {
                let running = script.running();
                script.next.is_some()
                    || running.is_some_and(|it| it.engine.shared().fetches.has_unread())
            };
            if !self.desktop_plugins.scripts.iter().any(waits) {
                return changed;
            }
        }
    }

    /// `App::on_rest` callback that frees what the scripts left behind. Never changes the screen.
    pub fn on_rest(&mut self, _tx: &mut Tx) -> bool {
        for script in &self.desktop_plugins.scripts {
            if let Some(running) = script.running() {
                running.engine.collect_garbage();
            }
        }
        false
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
            // The window can keep the nodes of the last script for a while, and with them its clocks.
            host.clocks.clear();
            tx.cancel_wake(CLOCK_WAKE);
            tx.cancel_wake(AGE_WAKE);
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
        changed |= self.start_next(now, tx);
        // After the newer versions, because one that fails leaves its script in the pause.
        self.start_again(now, tx);
        self.report_ids_once(tx);

        self.update_snapshots();
        let snapshots = Rc::clone(&self.desktop_plugins.snapshots);
        let before = View::ALL.map(|view| snapshots.revision(view));
        for id in &ids {
            changed |= self.end_drawing(id, tx);
            changed |= self.tell_script(id, tx);
            changed |= self.poll_script(id, now, tx);
        }
        for id in &ids {
            changed |= self.draw_script(id, tx);
        }
        for script in &mut self.desktop_plugins.scripts {
            script.spent = Spent::default();
        }
        self.update_snapshots();
        if before != View::ALL.map(|view| snapshots.revision(view)) {
            // A script changed what others had read before it in this frame.
            tx.wake_after(Duration::ZERO);
        }
        self.wake_for_ages(tx);
        self.tick_clocks(tx);
        changed
    }

    /// Takes in what `id` did while it drew its cards for the last frame, and stops it when that
    /// took too long. Returns whether something on screen can differ.
    fn end_drawing(&mut self, id: &str, tx: &mut Tx) -> bool {
        let Some(script) = self.desktop_plugins.get(id) else {
            return false;
        };
        let Some(running) = script.running() else {
            return false;
        };
        let engine = &running.engine;
        let had_time = engine.shared().end_frame();
        let (changed, thrown) = engine.settle_cards();
        for error in thrown {
            script.note(LogLevel::Error, &error);
        }
        if !had_time {
            self.stop_script(id, Limit::Time, tx);
            return true;
        }
        changed
    }

    /// Runs the timers and promises of `id` that are due. Returns whether something on screen can
    /// differ.
    fn poll_script(&mut self, id: &str, now: f64, tx: &mut Tx) -> bool {
        self.update_snapshots();
        let host = &mut self.desktop_plugins;
        let engine = host.engine(id);
        let polled = engine
            .as_ref()
            .map(|engine| host.call_in_frame(id, engine, |engine| engine.poll(now, tx)));
        let (Some(engine), Some(polled)) = (engine, polled) else {
            return false;
        };
        // The script can have read answers, which frees their places.
        self.send_fetches(id);
        // Before a limit, other callbacks can have run to their end.
        let mut changed = self.serve_script(id, tx);
        match polled {
            // The dialog shows the log, which each callback can write to.
            Ok(ran) => changed |= ran && self.desktop_plugins.dialog_open,
            Err(limit) if self.desktop_plugins.runs_in(id, &engine) => {
                self.stop_script(id, limit, tx);
                changed = true;
            }
            Err(_) => {}
        }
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
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        let mut due = Vec::new();
        for script in &mut host.scripts {
            let ScriptState::Stopped(stop) = &script.state else {
                continue;
            };
            // A newer version that is about to start takes its place.
            let (AfterStop::StartsAt(at), None) = (stop.then, &script.next) else {
                continue;
            };
            if at <= now {
                due.push((script.id().to_owned(), Rc::clone(&stop.version)));
                script.state = ScriptState::Starting;
            } else {
                tx.wake_after(Duration::from_secs_f64(at - now));
            }
        }
        for (id, version) in due {
            host.begin(&id, version, Cause::Again, &compiler);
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

    /// Calls the listeners of `id` for each view that changed since their last call. Returns
    /// whether something on screen can differ.
    fn tell_script(&mut self, id: &str, tx: &mut Tx) -> bool {
        let snapshots = Rc::clone(&self.desktop_plugins.snapshots);
        let mut changed = false;
        for view in View::ALL {
            self.update_snapshots();
            let script = self.desktop_plugins.get_mut(id);
            let Some(ScriptState::Running(running)) = script.map(|script| &mut script.state) else {
                return changed;
            };
            let revision = snapshots.revision(view);
            let told = std::mem::replace(&mut running.told[view as usize], revision);
            if told == revision {
                continue;
            }
            let engine = Rc::clone(&running.engine);
            for listener in engine.shared().listeners(view) {
                self.update_snapshots();
                let notify = |engine: &Engine| engine.notify(view, listener, tx);
                let told = self.desktop_plugins.call_in_frame(id, &engine, notify);
                if let Err(limit) = told {
                    self.stop_script(id, limit, tx);
                    return true;
                }
                changed |= self.serve_script(id, tx);
                if !self.desktop_plugins.runs_in(id, &engine) {
                    return true;
                }
            }
        }
        changed
    }

    /// Has a script draw its status bar entries and sidebar sections that are on screen and can look
    /// different now, and checks its cards, which the view draws. A plugin with one of the three on
    /// screen starts.
    fn draw_script(&mut self, id: &str, tx: &mut Tx) -> bool {
        if !shell::shows_shell(self) {
            return false;
        }
        let EntryNames {
            status_bar: mut entries,
            sidebar: mut sections,
        } = self.desktop_plugins.entry_names(id);
        entries.retain(|(_, full)| self.slots.status_bar.lists(full));
        sections.retain(|(_, full)| shell::sidebar::shows(self, full));
        let has_card = !self.cards_on_screen(id).is_empty();
        let compiler = self.compiler();
        let host = &mut self.desktop_plugins;
        let Some(script) = host.get_mut(id) else {
            return false;
        };
        if (has_card || !entries.is_empty() || !sections.is_empty())
            && let ScriptState::Waiting(version, cause) = &script.state
        {
            let (version, cause) = (Rc::clone(version), *cause);
            host.begin(id, version, cause, &compiler);
            tx.wake_after(Duration::ZERO);
            return true;
        }
        // A timer or a listener can have changed the data. An entry can't.
        self.update_snapshots();
        let mut changed = self.draw_entries::<Status>(id, &entries, tx);
        changed |= self.draw_entries::<Section>(id, &sections, tx);
        changed | self.check_cards(id)
    }

    /// Has a script draw `entries`, which are those of one slot that are on screen, and forgets what
    /// its others showed. Each has the ID that the script uses and the full one. Returns whether
    /// something on screen can differ.
    fn draw_entries<T: Shows>(
        &mut self,
        id: &str,
        entries: &[(String, String)],
        tx: &mut Tx,
    ) -> bool {
        let Some(running) = self.desktop_plugins.running_mut(id) else {
            return false;
        };
        let drawn = T::drawn(running);
        let before = drawn.len();
        drawn.retain(|(entry, _)| entries.iter().any(|(shown, _)| shown == entry));
        let mut changed = drawn.len() != before;
        for (entry, full) in entries {
            changed |= self.draw_entry::<T>(id, entry, full, tx);
            changed |= self.serve_script(id, tx);
        }
        changed | self.check_presses::<T>(id)
    }

    /// Has a script draw one entry when it can look different now. Returns whether it did.
    fn draw_entry<T: Shows>(&mut self, id: &str, entry: &str, full: &str, tx: &mut Tx) -> bool {
        let theme = self.theme.id();
        let host = &mut self.desktop_plugins;
        let Some(running) = host.running_mut(id) else {
            return false;
        };
        let engine = Rc::clone(&running.engine);
        let version = engine.version();
        let drawn = T::drawn(running);
        let place = drawn.iter().position(|(drawn, _)| drawn == entry);
        let old = place.map(|at| &drawn[at].1);
        if old.is_some_and(|drawn| !drawn.basis.is_stale(version, theme, engine.shared())) {
            return false;
        }
        let refusals = old.map(|drawn| drawn.refusals.clone()).unwrap_or_default();
        let shown = host.call_in_frame(id, &engine, |engine| engine.show(T::SLOT, entry));
        let (shown, reading) = match shown {
            Ok(shown) => shown,
            Err(limit) => {
                self.stop_script(id, limit, tx);
                return true;
            }
        };
        let Some(script) = host.get_mut(id) else {
            return false;
        };
        let name = script.name().to_owned();
        let log = Rc::clone(&script.log);
        let ScriptState::Running(running) = &mut script.state else {
            return false;
        };
        let thrown = shown.map_err(|error| describe(&error, running.version.code()));
        let item = thrown.and_then(|data| {
            let decoded = read_item::<T>(&data, running.version.unknown_fields());
            let decoded = decoded.map_err(|error| format!("{full}: {error}"));
            let decoded = decoded.inspect_err(|error| {
                log.borrow_mut().push(LogLevel::Error, error);
            })?;
            if !decoded.unknown.is_empty() {
                let note = format!("{full}: ignored {}", decoded.unknown.join(", "));
                log.borrow_mut().push_once(LogLevel::Warn, &note);
            }
            for warning in &decoded.warnings {
                let note = format!("{full}: {warning}");
                log.borrow_mut().push_once(LogLevel::Warn, &note);
            }
            Ok(decoded.item)
        });
        if let Err(problem) = &item {
            tracing::warn!(plugin = %id, %name, %problem, "Entry of a script not drawn");
        }
        let now = Drawn {
            item,
            refusals,
            basis: Basis::new(version, theme, reading, engine.shared()),
        };
        let drawn = T::drawn(running);
        match place {
            Some(at) => drawn[at].1 = now,
            None => drawn.push((entry.to_owned(), now)),
        }
        true
    }

    /// Decides which presses on the entries of `id` in one slot can run, and notes each refusal when
    /// it is new. Returns whether one changed.
    fn check_presses<T: Shows>(&mut self, id: &str) -> bool {
        let Some(running) = self.desktop_plugins.running_mut(id) else {
            return false;
        };
        let mut entries = std::mem::take(T::drawn(running));
        let mut changed = false;
        for (_, drawn) in &mut entries {
            let mut refusals = BTreeSet::new();
            let items = drawn.item.iter_mut().flatten();
            for press in items.flat_map(Shows::presses) {
                let refused = match &press.call {
                    Ok(call) => self.refuses_script(id, call),
                    Err(refusal) => Some(refusal.clone()),
                };
                refusals.extend(refused.clone());
                changed |= press.refused != refused;
                press.refused = refused;
            }
            for reason in refusals.difference(&drawn.refusals) {
                self.note_refusal(id, reason);
            }
            drawn.refusals = refusals;
        }
        if let Some(running) = self.desktop_plugins.running_mut(id) {
            *T::drawn(running) = entries;
        }
        changed
    }

    /// Wakes the window when an age that an entry, a section, or a card on screen shows changes.
    fn wake_for_ages(&self, tx: &mut Tx) {
        let now = self.desktop_plugins.snapshots.now();
        let mut times = BTreeSet::new();
        for script in &self.desktop_plugins.scripts {
            let Some(running) = script.running() else {
                continue;
            };
            let status = running.status.iter().map(|(_, drawn)| &drawn.basis);
            let sections = running.sections.iter().map(|(_, drawn)| &drawn.basis);
            for basis in status.chain(sections) {
                times.extend(basis.ages.keys().cloned());
            }
            for card in self.cards_on_screen(script.id()) {
                times.extend(running.engine.card_ages(card.number).into_keys());
            }
        }
        let next = times.iter().filter_map(|time| next_age(time, now)).min();
        match next.filter(|_| self.deterministic_now_ms.is_none()) {
            Some(secs) => tx.wake_after_key(AGE_WAKE, Duration::from_secs(secs)),
            None => tx.cancel_wake(AGE_WAKE),
        }
    }

    /// Has the clocks in the cards on screen show the time, and wakes the window when the next one is
    /// due. This enters no script and builds no view.
    fn tick_clocks(&self, tx: &mut Tx) {
        if self.deterministic_now_ms.is_some() {
            tx.cancel_wake(CLOCK_WAKE);
            return;
        }
        let host = &self.desktop_plugins;
        let on_screen = host.scripts.iter().flat_map(|script| {
            let run = script.running().map(|running| running.engine.run);
            run.into_iter().flat_map(|run| {
                let cards = self.cards_on_screen(script.id()).into_iter();
                cards.map(move |card| card_clocks(run, card.number))
            })
        });
        let on_screen: Vec<String> = on_screen.collect();
        let now = host.snapshots.now().timestamp_millis();
        let is_shown = |key: &str| on_screen.iter().any(|card| key.starts_with(card));
        match host.clocks.tick_held(now, is_shown) {
            Some(cadence) => tx.wake_after_key(CLOCK_WAKE, cadence),
            None => tx.cancel_wake(CLOCK_WAKE),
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

fn read_item<T: Shows>(data: &Data, unknown: UnknownFields) -> Result<Decoded<T>, String> {
    let decoded = T::decode(data)?;
    match decoded.unknown.first() {
        Some(field) if unknown == UnknownFields::Refuse => {
            Err(format!("there is no field {field}"))
        }
        _ => Ok(decoded),
    }
}

/// The seconds until [`relative_time_at`](crate::state::relative_time_at) says something else.
fn next_age(time: &str, now: DateTime<Utc>) -> Option<u64> {
    let time = DateTime::parse_from_rfc3339(time).ok()?;
    let age = now
        .signed_duration_since(time.with_timezone(&Utc))
        .num_seconds();
    let left = match age {
        ..60 => 60 - age,
        60..3600 => 60 - age % 60,
        _ => 3600 - age % 3600,
    };
    u64::try_from(left).ok()
}
