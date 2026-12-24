//! What the running scripts add to the app's commands, keys, and slots.

use rune::Chord;
use tracing::warn;
use usine_rune_core::plugins::full_id;

use super::engine::ListedKey;
use super::{HostedScript, PluginHost, ScriptState};
use crate::commands::{Command, CommandId, no_surface_over_page};
use crate::registry::Owner;
use crate::slots::Entry;
use crate::state::AppState;

/// What one script adds, under its own IDs.
struct Additions {
    script: String,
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
            ScriptState::Waiting | ScriptState::Starting | ScriptState::Running(_)
        );
        self.declared().filter(|_| adds)
    }

    /// What its manifest declares, or what `init.js` registered.
    fn declared(&self) -> Option<Additions> {
        let mut added = Additions {
            script: self.id().to_owned(),
            name: self.name().to_owned(),
            commands: Vec::new(),
            entries: Vec::new(),
            keys: Vec::new(),
        };
        if self.is_users() {
            let listed = &self.running()?.listed;
            let commands = listed.commands.iter();
            added.commands = commands
                .map(|c| (c.id.clone(), c.title.clone(), None))
                .collect();
            let entries = listed.entries.iter();
            added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
            added.keys = listed.keys.clone();
            return Some(added);
        }
        let declared = &self.manifest()?.contributes;
        let commands = declared.commands.iter().map(|command| {
            let key = command.key.as_ref().and_then(|key| key.parse().ok());
            (command.id.clone(), command.title.clone(), key)
        });
        added.commands = commands.collect();
        let entries = declared.slots.status_bar.iter();
        added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
        Some(added)
    }
}

impl PluginHost {
    /// The commands of a script, also while it is off: the full ID, and the title.
    pub(crate) fn commands_of(&self, id: &str) -> Vec<(String, String)> {
        let added = self.get(id).and_then(HostedScript::declared);
        let commands = added.into_iter().flat_map(|added| added.commands);
        commands
            .map(|(command, title, _)| (full_id(id, &command), title))
            .collect()
    }

    /// The full IDs of a script's status bar entries, also while it is off.
    pub(crate) fn entries_of(&self, id: &str) -> Vec<String> {
        let added = self.get(id).and_then(HostedScript::declared);
        let entries = added.into_iter().flat_map(|added| added.entries);
        entries.map(|(entry, _)| full_id(id, &entry)).collect()
    }

    /// The title of the command that the script calls `command`.
    pub(super) fn command_title(&self, id: &str, command: &str) -> String {
        let full = full_id(id, command);
        let mut commands = self.commands_of(id).into_iter();
        let title = commands.find_map(|(id, title)| (id == full).then_some(title));
        title.unwrap_or(full)
    }
}

impl AppState {
    /// Registers what every script adds, always in the same order: the plugins by ID, then
    /// `init.js`. A script that starts again would otherwise come last and lose a key that it had.
    pub(super) fn register_scripts(&mut self) {
        for id in std::mem::take(&mut self.desktop_plugins.registered) {
            self.remove_owner(&Owner::Script(id));
        }
        for script in &mut self.desktop_plugins.scripts {
            if script.is_users()
                && let ScriptState::Running(running) = &mut script.state
                // A limit that ended the engine shows at its next entry.
                && let Ok(listed) = running.engine.listed()
            {
                running.listed = listed;
            }
        }
        let scripts = self.desktop_plugins.scripts.iter();
        let added: Vec<_> = scripts.filter_map(HostedScript::additions).collect();
        for added in added {
            self.desktop_plugins.registered.push(added.script.clone());
            self.register_additions(added);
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
        let owner = Owner::Script(script.clone());
        for (command, title, chord) in commands {
            let id = match CommandId::try_from(full_id(&script, &command)) {
                Ok(id) => id,
                Err(error) => {
                    warn!(plugin = %script, %error, "Command left out");
                    continue;
                }
            };
            let of = script.clone();
            let mut entry = Command::new(id, title, move |state, tx| {
                state.run_script_command(&of, &command, tx)
            })
            .subtitle(name.clone())
            .when(no_surface_over_page);
            if let Some(chord) = chord {
                entry = entry.chord(chord);
            }
            self.commands.register_for(owner.clone(), entry);
        }
        for (entry, position) in entries {
            let of = script.clone();
            let mut slot_entry = Entry::optional(full_id(&script, &entry), move |state| {
                state.script_item(&of, &entry)
            });
            if let Some(position) = position {
                slot_entry = slot_entry.at(position);
            }
            self.slots
                .status_bar
                .register_for(owner.clone(), slot_entry);
        }
        for ListedKey { chord, command } in keys {
            let Ok(chord) = chord.parse::<Chord>() else {
                continue;
            };
            match command {
                Some(command) => self.commands.bind(owner.clone(), chord, command.as_str()),
                None => self.commands.free(owner.clone(), chord),
            }
        }
    }
}
