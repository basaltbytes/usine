//! What the scripts add to the app's commands, keys, and slots.

use rune::Chord;
use rune_psychoscript::LogLevel;
use tracing::warn;
use usine_rune_core::plugins::{ScriptId, one_line};

use super::engine::ListedKey;
use super::pages::CardSlot;
use super::{HostedScript, PluginHost, ScriptState};
use crate::commands::{Command, CommandCall, CommandId, no_surface_over_page};
use crate::registry::Owner;
use crate::slots::Entry;
use crate::state::AppState;

/// The longest title of a command, a section, a card, or a page that the app shows whole.
pub(super) const MAX_TITLE: usize = 100;

/// A command of a script, for the details in **Desktop plugins**.
pub(crate) struct AddedCommand {
    /// The full ID.
    pub id: String,
    pub title: String,
    /// The keys that the script asks for, whether or not it has them.
    pub keys: Vec<Chord>,
}

/// What one script adds, under its own IDs.
struct Additions {
    script: ScriptId,
    name: String,
    /// The ID, the title, and the default chord of each command.
    commands: Vec<(String, String, Option<Chord>)>,
    entries: Vec<(String, Option<u16>)>,
    sections: Vec<AddedSection>,
    cards: Vec<AddedCard>,
    keys: Vec<ListedKey>,
}

/// The entries of a script that the app draws from plain data, by slot. Each has the ID that the
/// script uses and the full one.
#[derive(Default)]
pub(super) struct EntryNames {
    pub status_bar: Vec<(String, String)>,
    pub sidebar: Vec<(String, String)>,
}

/// A section of a script in the sidebar.
#[derive(Clone)]
pub(super) struct AddedSection {
    /// The ID that the script uses.
    pub id: String,
    pub title: String,
    pub position: Option<u16>,
}

/// What a script draws from `ui` nodes: a card on Overview, a section of an inspector, or a page.
#[derive(Clone)]
pub(super) struct AddedCard {
    pub slot: CardSlot,
    /// The ID that the script uses.
    pub id: String,
    pub title: String,
    /// Only a page has one.
    pub icon: Option<String>,
    pub position: Option<u16>,
    /// Tells the card from the others of its script.
    pub number: u64,
}

impl HostedScript {
    /// What the script adds now.
    fn additions(&self) -> Option<Additions> {
        match self.state {
            ScriptState::Waiting(..) | ScriptState::Starting | ScriptState::Running(_) => {
                self.declared()
            }
            // Its cards say why they don't show.
            ScriptState::Stopped(_) => self.declared().map(|added| Additions {
                commands: Vec::new(),
                entries: Vec::new(),
                sections: Vec::new(),
                keys: Vec::new(),
                ..added
            }),
            ScriptState::Off | ScriptState::Refused(_) => None,
        }
    }

    /// Whether the app can show what the script adds, if only the error of one that stopped.
    pub(super) fn adds(&self) -> bool {
        !matches!(self.state, ScriptState::Off | ScriptState::Refused(_))
    }

    /// What its manifest declares, or what `init.js` registered.
    fn declared(&self) -> Option<Additions> {
        let version = self.current()?;
        let mut added = Additions {
            script: version.id().clone(),
            name: version.name().to_owned(),
            commands: Vec::new(),
            entries: Vec::new(),
            sections: Vec::new(),
            cards: Vec::new(),
            keys: Vec::new(),
        };
        if let Some(declared) = version.declared() {
            let commands = declared.commands.iter();
            added.commands = commands
                .map(|c| (c.id.clone(), one_line(&c.title, MAX_TITLE), c.key))
                .collect();
            let entries = declared.entries.iter();
            added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
            let sections = declared.sections.iter();
            added.sections = sections
                .map(|section| AddedSection {
                    id: section.id.clone(),
                    title: one_line(&section.title, MAX_TITLE),
                    position: section.position,
                })
                .collect();
            let cards = declared.cards.iter().zip(1..);
            added.cards = cards
                .map(|(card, number)| AddedCard {
                    slot: card.slot,
                    id: card.id.to_owned(),
                    title: one_line(card.title, MAX_TITLE),
                    icon: card.icon.map(str::to_owned),
                    position: card.position,
                    number,
                })
                .collect();
        } else {
            let listed = &self.running()?.listed;
            let commands = listed.commands.iter();
            added.commands = commands
                .map(|c| (c.id.clone(), one_line(&c.title, MAX_TITLE), None))
                .collect();
            let entries = listed.entries.iter();
            added.entries = entries.map(|e| (e.id.clone(), e.position)).collect();
            let sections = listed.sections.iter();
            added.sections = sections
                .map(|section| AddedSection {
                    id: section.id.clone(),
                    title: one_line(&section.title, MAX_TITLE),
                    position: section.position,
                })
                .collect();
            let cards = listed.cards.iter();
            added.cards = cards
                .map(|card| AddedCard {
                    slot: card.slot,
                    id: card.id.clone(),
                    title: one_line(&card.title, MAX_TITLE),
                    icon: card.icon.clone(),
                    position: card.position,
                    number: card.number,
                })
                .collect();
            added.keys = listed.keys.clone();
        }
        Some(added)
    }

    /// The script's own IDs of its commands, also when the app can't run it. `None` when nothing
    /// says which ones it has.
    fn known_commands(&self) -> Option<Vec<String>> {
        if let Some(added) = self.declared() {
            return Some(added.commands.into_iter().map(|(id, ..)| id).collect());
        }
        let declared = self.files.contributes()?.commands.iter();
        Some(declared.map(|command| command.id.clone()).collect())
    }
}

impl PluginHost {
    /// The commands of a script, also while it is off.
    pub(crate) fn commands_of(&self, id: &str) -> Vec<AddedCommand> {
        let Some(added) = self.get(id).and_then(HostedScript::declared) else {
            return Vec::new();
        };
        let commands = added.commands.into_iter();
        commands
            .map(|(command, title, chord)| {
                let id = added.script.full(&command);
                let own = |key: &&ListedKey| key.command.as_ref() == Some(&id);
                let bound = added.keys.iter().filter(own);
                let bound = bound.filter_map(|key| key.chord.parse().ok());
                let keys = chord.into_iter().chain(bound).collect();
                AddedCommand { id, title, keys }
            })
            .collect()
    }

    /// The full IDs of a script's status bar entries, also while it is off.
    pub(crate) fn entries_of(&self, id: &str) -> Vec<String> {
        let entries = self.entry_names(id).status_bar.into_iter();
        entries.map(|(_, full)| full).collect()
    }

    /// The status bar entries and sidebar sections of a script.
    pub(super) fn entry_names(&self, id: &str) -> EntryNames {
        let Some(added) = self.get(id).and_then(HostedScript::declared) else {
            return EntryNames::default();
        };
        let Additions {
            script,
            entries,
            sections,
            ..
        } = added;
        let names = |own: String| {
            let full = script.full(&own);
            (own, full)
        };
        EntryNames {
            status_bar: entries.into_iter().map(|(entry, _)| names(entry)).collect(),
            sidebar: sections.into_iter().map(|s| names(s.id)).collect(),
        }
    }

    /// A script's cards, inspector sections, and pages, each with its full ID.
    pub(super) fn cards_of(&self, id: &str) -> Vec<(AddedCard, String)> {
        let Some(added) = self.get(id).and_then(HostedScript::declared) else {
            return Vec::new();
        };
        let cards = added.cards.into_iter();
        cards
            .map(|card| {
                let full = added.script.full(&card.id);
                (card, full)
            })
            .collect()
    }

    /// Whether `command` belongs to a script that has no commands registered now, because it is off
    /// or it failed. When nothing says which commands it has, each one that it could declare counts.
    fn brings_back(&self, command: &CommandId) -> bool {
        let id = command.area();
        let Some(script) = self.get(id) else {
            return false;
        };
        let stopped = matches!(script.state, ScriptState::Stopped(_));
        if !stopped && self.registered.iter().any(|registered| registered == id) {
            return false;
        }
        let command = command.to_string();
        match script.known_commands() {
            Some(known) => known.iter().any(|own| format!("{id}.{own}") == command),
            None => script.files.can_declare(&command),
        }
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
        let mut unbound = self.commands.unknown_in_scripts();
        unbound.retain(|(_, _, command)| !self.desktop_plugins.brings_back(command));
        for script in &mut self.desktop_plugins.scripts {
            let own = unbound.iter().filter(|(of, ..)| of == script.files.id());
            let unbound: Vec<_> = own
                .map(|(_, chord, id)| format!("{chord} is bound to {id}, which isn't a command."))
                .collect();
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
            sections,
            cards,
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
                entry = entry.chord_if_free(chord);
            }
            added.push(entry);
        }
        for (entry, position) in entries {
            let of = script.clone();
            let entry = Entry::optional(script.full(&entry), move |state| {
                state.script_item(of.as_str(), &entry)
            });
            let entry = placed(entry, position);
            self.slots.status_bar.register_for(owner.clone(), entry);
        }
        for section in sections {
            let of = script.clone();
            let full = script.full(&section.id);
            let position = section.position;
            let entry = Entry::optional(full.clone(), move |state| {
                state.script_section(of.as_str(), &section, &full)
            });
            let entry = placed(entry, position);
            self.slots.sidebar.register_for(owner.clone(), entry);
        }
        for card in cards {
            let of = script.clone();
            let full = script.full(&card.id);
            let position = card.position;
            let inspector = match card.slot {
                CardSlot::AgentInspector => &mut self.slots.agent_inspector,
                CardSlot::WorkerInspector => &mut self.slots.worker_inspector,
                // The command `page.open` lists and opens the pages.
                CardSlot::Page => continue,
                CardSlot::Overview => {
                    let entry =
                        Entry::optional(full, move |state| state.script_card(of.as_str(), &card));
                    let entry = placed(entry, position);
                    self.slots.overview.register_for(owner.clone(), entry);
                    continue;
                }
            };
            let entry = Entry::optional(full, move |state| {
                state.script_inspector_section(of.as_str(), &card)
            });
            inspector.register_for(owner.clone(), placed(entry, position));
        }
        let keys = keys.into_iter().filter_map(|ListedKey { chord, command }| {
            let call = command.map(|command| CommandCall::from(command.as_str()));
            Some((chord.parse::<Chord>().ok()?, call))
        });
        self.commands.register_all(&owner, added, keys.collect());
    }
}

/// `entry` at the position that its script asks for.
fn placed<T>(entry: Entry<T>, position: Option<u16>) -> Entry<T> {
    match position {
        Some(position) => entry.at(position),
        None => entry,
    }
}
