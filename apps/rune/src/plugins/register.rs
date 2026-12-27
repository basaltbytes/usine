//! What the running scripts add to the app's commands, keys, and slots.

use rune::Chord;
use rune_psychoscript::LogLevel;
use tracing::warn;
use usine_rune_core::plugins::{ScriptId, one_line};

use super::engine::ListedKey;
use super::{HostedScript, PluginHost, ScriptState};
use crate::commands::{Command, CommandCall, CommandId, no_surface_over_page};
use crate::registry::Owner;
use crate::slots::Entry;
use crate::state::AppState;

/// The longest title of a command that the app shows whole.
const MAX_TITLE: usize = 100;

/// What one script adds, under its own IDs.
struct Additions {
    script: ScriptId,
    name: String,
    /// The ID, the title, and the default chord of each command.
    commands: Vec<(String, String, Option<Chord>)>,
    entries: Vec<(String, Option<u16>)>,
    keys: Vec<ListedKey>,
}

impl HostedScript {
    /// What the script adds now.
    fn additions(&self) -> Option<Additions> {
        let adds = matches!(
            self.state,
            ScriptState::Waiting(..) | ScriptState::Starting | ScriptState::Running(_)
        );
        self.declared().filter(|_| adds)
    }

    /// What its manifest declares, or what `init.js` registered.
    fn declared(&self) -> Option<Additions> {
        let version = self.current()?;
        let mut added = Additions {
            script: version.id().clone(),
            name: version.name().to_owned(),
            commands: Vec::new(),
            entries: Vec::new(),
            keys: Vec::new(),
        };
        if let Some((commands, entries)) = version.declared() {
            let commands = commands.iter();
            added.commands = commands
                .map(|c| (c.id.clone(), one_line(&c.title, MAX_TITLE), c.key))
                .collect();
            let entries = entries.iter();
            added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
        } else {
            let listed = &self.running()?.listed;
            let commands = listed.commands.iter();
            added.commands = commands
                .map(|c| (c.id.clone(), one_line(&c.title, MAX_TITLE), None))
                .collect();
            let entries = listed.entries.iter();
            added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
            added.keys = listed.keys.clone();
        }
        Some(added)
    }
}

impl PluginHost {
    /// The commands of a script, also while it is off: the full ID, and the title.
    pub(crate) fn commands_of(&self, id: &str) -> Vec<(String, String)> {
        let Some(added) = self.get(id).and_then(HostedScript::declared) else {
            return Vec::new();
        };
        let commands = added.commands.into_iter();
        commands
            .map(|(command, title, _)| (added.script.full(&command), title))
            .collect()
    }

    /// The full IDs of a script's status bar entries, also while it is off.
    pub(crate) fn entries_of(&self, id: &str) -> Vec<String> {
        let entries = self.entry_names(id).into_iter();
        entries.map(|(_, full)| full).collect()
    }

    /// A script's status bar entries, each with the ID that the script uses and the full one.
    pub(super) fn entry_names(&self, id: &str) -> Vec<(String, String)> {
        let Some(added) = self.get(id).and_then(HostedScript::declared) else {
            return Vec::new();
        };
        let entries = added.entries.into_iter();
        entries
            .map(|(entry, _)| {
                let full = added.script.full(&entry);
                (entry, full)
            })
            .collect()
    }

    /// The title of the command that the script calls `command`.
    pub(super) fn command_title(&self, id: &str, command: &str) -> String {
        let added = self.get(id).and_then(HostedScript::declared);
        let mut commands = added.into_iter().flat_map(|added| added.commands);
        let title = commands.find_map(|(id, title, _)| (id == command).then_some(title));
        title.unwrap_or_else(|| format!("{id}.{command}"))
    }
}

impl AppState {
    /// Registers what every script adds, always in the same order: the plugins by ID, then
    /// `init.js`. A script that starts again would otherwise come last and lose a key that it had.
    pub(super) fn register_scripts(&mut self) {
        for id in std::mem::take(&mut self.desktop_plugins.registered) {
            self.remove_owner(&Owner::Script(id));
        }
        let scripts = self.desktop_plugins.scripts.iter();
        let added: Vec<_> = scripts.filter_map(HostedScript::additions).collect();
        for added in added {
            let id = added.script.as_str().to_owned();
            self.desktop_plugins.registered.push(id);
            self.register_additions(added);
        }
        self.name_unbound_keys();
    }

    /// Adds a line to the log of each script that has a key for a command that doesn't exist, once
    /// for as long as it doesn't.
    fn name_unbound_keys(&mut self) {
        let host = &self.desktop_plugins;
        // The commands of a script that is off, or that failed, come back with it.
        let is_away = |area: &str| {
            host.get(area).is_some() && !host.registered.iter().any(|script| script == area)
        };
        let is_unbound = |command: &str| {
            let id = CommandCall::from(command).id;
            self.commands.is_open_to_plugins(&id).is_none() && !is_away(id.area())
        };
        let mut unbound = Vec::new();
        for script in &host.scripts {
            let keys = script.running().into_iter().flat_map(|r| &r.listed.keys);
            let named = keys.filter_map(|key| {
                let command = key.command.as_deref().filter(|id| is_unbound(id))?;
                let (chord, id) = (&key.chord, CommandCall::from(command).id);
                Some(format!("{chord} is bound to {id}, which isn't a command."))
            });
            unbound.push(named.collect::<Vec<_>>());
        }
        for (script, unbound) in self.desktop_plugins.scripts.iter_mut().zip(unbound) {
            let ScriptState::Running(running) = &mut script.state else {
                continue;
            };
            let named = std::mem::replace(&mut running.unbound, unbound.clone());
            for problem in unbound.iter().filter(|problem| !named.contains(problem)) {
                warn!(plugin = %script.files.id(), %problem, "Key of a script has no effect");
                script.log.borrow_mut().push(LogLevel::Warn, problem);
            }
        }
    }

    fn register_additions(&mut self, added: Additions) {
        let Additions {
            script,
            name,
            commands,
            entries,
            keys,
        } = added;
        let owner = Owner::Script(script.as_str().to_owned());
        let mut added = Vec::new();
        for (command, title, chord) in commands {
            let id = match CommandId::try_from(script.full(&command)) {
                Ok(id) => id,
                Err(error) => {
                    warn!(plugin = %script, %error, "Command left out");
                    continue;
                }
            };
            let of = script.clone();
            let mut entry = Command::new(id, title, move |state, tx| {
                state.run_script_command(of.as_str(), &command, tx)
            })
            .subtitle(name.clone())
            .when(no_surface_over_page);
            if let Some(chord) = chord {
                entry = entry.chord(chord);
            }
            added.push(entry);
        }
        for (entry, position) in entries {
            let of = script.clone();
            let mut slot_entry = Entry::optional(script.full(&entry), move |state| {
                state.script_item(of.as_str(), &entry)
            });
            if let Some(position) = position {
                slot_entry = slot_entry.at(position);
            }
            self.slots
                .status_bar
                .register_for(owner.clone(), slot_entry);
        }
        let keys = keys.into_iter().filter_map(|ListedKey { chord, command }| {
            let call = command.map(|command| CommandCall::from(command.as_str()));
            Some((chord.parse::<Chord>().ok()?, call))
        });
        self.commands.register_all(&owner, added, keys.collect());
    }
}
