//! Which chord runs which command: the operator's own bindings, then those that code sets, then
//! the commands' default chords, which several commands can share.

use std::fmt;

use rune::{Chord, ChordKey, ChordMod, KeyEvent, KeyPlatform, Tx};
use serde_json::Value;
use usine_rune_core::config::is_id_like;

use super::{Command, CommandCall, Commands, PageTarget, Run, names_page_item, page_target};
use crate::registry::{Owner, Registry};

/// A key binding that has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedBinding {
    /// The entry in quotes, or its place in the file.
    entry: String,
    reason: SkipReason,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SkipReason {
    NotAnObject,
    Chord,
    /// Not a command ID. Holds the JSON type.
    Value(&'static str),
    UnknownCommand(String),
    NeedsTarget(String),
    TakesNoTarget(String),
    EmptyTarget(String),
    Target {
        id: String,
        target: String,
    },
}

impl Commands {
    /// Binds a chord to a command from code. The binding goes before the default chords and an
    /// earlier binding of the same chord, and after the operator's own `keymap`. It can name a
    /// command that is registered later.
    pub fn bind(&mut self, owner: Owner, chord: Chord, call: impl Into<CommandCall>) {
        self.keymap.bind(owner, chord, Some(call.into()));
        self.keymap.rebuild(&self.registered);
    }

    /// Takes a chord from the default command and from an earlier binding, so that no command
    /// has it. It ranks as a binding from [`Self::bind`], and [`Self::unbind`] removes it.
    pub fn free(&mut self, owner: Owner, chord: Chord) {
        self.keymap.bind(owner, chord, None);
        self.keymap.rebuild(&self.registered);
    }

    /// Removes a binding of `owner`, and puts back what the chord ran before it.
    pub fn unbind(&mut self, owner: &Owner, chord: &Chord) {
        self.keymap.unbind(owner, chord);
        self.keymap.rebuild(&self.registered);
    }

    /// Does what [`Self::register_for`] does for each of `commands`, and then [`Self::bind`] for
    /// each of `keys`, or [`Self::free`] for a chord without a command. The keymap follows once.
    pub(crate) fn register_all(
        &mut self,
        owner: &Owner,
        commands: Vec<Command>,
        keys: Vec<(Chord, Option<CommandCall>)>,
    ) {
        for command in commands {
            self.registered.register(owner.clone(), command);
        }
        for (chord, call) in keys {
            self.keymap.bind(owner.clone(), chord, call);
        }
        self.keymap.rebuild(&self.registered);
    }

    /// Applies the `keymap` object of `config.json` over the default chords and the bindings from
    /// code. Returns the entries that no command could make valid. [`Self::unresolved`] names the
    /// others that have no effect.
    pub fn set_keymap(&mut self, config: &Value) -> Vec<SkippedBinding> {
        self.keymap.configure(config, &self.registered)
    }

    /// The operator's bindings that don't fit the commands registered now. Each starts to work
    /// when a command that fits it is registered.
    pub fn unresolved(&self) -> Vec<SkippedBinding> {
        self.keymap.unresolved(&self.registered)
    }

    /// The bindings from code and the default chords that have no effect, and that the operator
    /// didn't override.
    pub fn unresolved_in_code(&self) -> Vec<SkippedBinding> {
        self.keymap.unresolved_in_code(&self.registered)
    }
}

pub(crate) fn json_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "a list",
        Value::Object(_) => "an object",
    }
}

impl SkippedBinding {
    /// The command that isn't registered, when that is what is wrong.
    pub(crate) fn unknown_command(&self) -> Option<&str> {
        match &self.reason {
            SkipReason::UnknownCommand(id) => Some(id),
            _ => None,
        }
    }
}

impl fmt::Display for SkippedBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let entry = &self.entry;
        match &self.reason {
            SkipReason::NotAnObject => write!(f, "{entry} (not an object)"),
            SkipReason::Chord => write!(f, "{entry} (unknown key)"),
            SkipReason::Value(found) => write!(f, "{entry} ({found}, not a command ID)"),
            SkipReason::UnknownCommand(id) => write!(f, "{entry} (no command {id})"),
            SkipReason::NeedsTarget(id) => write!(f, "{entry} ({id} needs a target)"),
            SkipReason::TakesNoTarget(id) => write!(f, "{entry} ({id} takes no target)"),
            SkipReason::EmptyTarget(id) => write!(f, "{entry} (no target after {id}:)"),
            SkipReason::Target { id, target } if !is_id_like(target) => {
                write!(f, "{entry} ({id} can't use its target, a string)")
            }
            SkipReason::Target { id, target } => {
                write!(f, "{entry} ({id} can't use the target \"{target}\")")
            }
        }
    }
}

struct Binding {
    /// As its author wrote it, or the label of a chord from code.
    entry: String,
    chord: Chord,
    /// `None` frees the chord: no key that comes after this binding runs a command.
    call: Option<CommandCall>,
}

impl Binding {
    fn skipped(&self, commands: &Registry<Command>) -> Option<SkippedBinding> {
        let reason = check(self.call.as_ref()?, commands).err()?;
        let entry = format!("\"{}\"", self.entry);
        Some(SkippedBinding { entry, reason })
    }
}

#[derive(Default)]
pub(super) struct Keymap {
    /// The operator's bindings, kept whole, so that an entry starts to work when its command is
    /// registered.
    operator: Vec<Binding>,
    /// The bindings from code, kept whole too. A later one goes before an earlier one.
    code: Vec<(Owner, Binding)>,
    /// The bindings in effect: the operator's, those from code, then the default ones. Only a
    /// default chord can hold several commands, in the order of registration.
    bindings: Vec<(Chord, Vec<CommandCall>)>,
    /// The chords in effect of each command, with the one to show first. The default ones are in
    /// the order that the command declares them.
    hints: Vec<(CommandCall, Chord)>,
    /// The default chords that have no effect, though nothing overrides them.
    skipped_defaults: Vec<SkippedBinding>,
    /// Changes with the bindings.
    pub(super) revision: u64,
}

impl Keymap {
    /// Replaces the operator's bindings. Returns the entries that can never work.
    pub(super) fn configure(
        &mut self,
        config: &Value,
        commands: &Registry<Command>,
    ) -> Vec<SkippedBinding> {
        self.operator.clear();
        let mut skipped = Vec::new();
        let mut skip = |entry, reason| skipped.push(SkippedBinding { entry, reason });
        match config {
            Value::Null => {}
            Value::Object(entries) => {
                for (index, (entry, value)) in entries.iter().enumerate() {
                    match parse(entry, value) {
                        Ok(binding) => self.operator.push(binding),
                        Err(SkipReason::Chord) if !is_id_like(entry) => {
                            skip(format!("keymap[{index}], a string"), SkipReason::Chord);
                        }
                        Err(reason) => skip(format!("\"{entry}\""), reason),
                    }
                }
            }
            _ => skip("\"keymap\"".to_owned(), SkipReason::NotAnObject),
        }
        self.rebuild(commands);
        skipped
    }

    pub(super) fn bind(&mut self, owner: Owner, chord: Chord, call: Option<CommandCall>) {
        self.unbind(&owner, &chord);
        let binding = Binding {
            entry: chord.label(),
            chord,
            call,
        };
        self.code.push((owner, binding));
    }

    pub(super) fn unbind(&mut self, owner: &Owner, chord: &Chord) {
        self.code
            .retain(|(other, binding)| other != owner || !same_keys(&binding.chord, chord));
    }

    pub(super) fn remove_owner(&mut self, owner: &Owner) {
        self.code.retain(|(other, _)| other != owner);
    }

    pub(super) fn unresolved(&self, commands: &Registry<Command>) -> Vec<SkippedBinding> {
        let operator = self.operator.iter();
        operator.filter_map(|b| b.skipped(commands)).collect()
    }

    pub(super) fn unresolved_in_code(&self, commands: &Registry<Command>) -> Vec<SkippedBinding> {
        let code = self.code.iter().filter_map(|(_, b)| b.skipped(commands));
        code.chain(self.skipped_defaults.iter().cloned()).collect()
    }

    pub(super) fn rebuild(&mut self, commands: &Registry<Command>) {
        self.revision += 1;
        let mut taken: Vec<Chord> = Vec::new();
        let mut layer = |bindings: &mut dyn DoubleEndedIterator<Item = &Binding>| {
            let mut own = Vec::new();
            // Two spellings can name the same keys, such as mod+k and cmd+k on macOS. The last wins.
            for binding in bindings.rev() {
                let valid = binding.skipped(commands).is_none();
                if !valid || taken.iter().any(|other| same_keys(&binding.chord, other)) {
                    continue;
                }
                taken.push(binding.chord);
                own.extend(binding.call.clone().map(|call| (binding.chord, vec![call])));
            }
            own.reverse();
            own
        };
        self.bindings = layer(&mut self.operator.iter());
        let code = layer(&mut self.code.iter().map(|(_, binding)| binding));
        self.bindings.extend(code);
        let set = self.bindings.iter();
        self.hints = set
            .flat_map(|(chord, calls)| calls.iter().map(|call| (call.clone(), *chord)))
            .collect();

        self.skipped_defaults.clear();
        let mut defaults: Vec<(Chord, Vec<CommandCall>)> = Vec::new();
        for command in commands.by_registration() {
            for (chord, target) in &command.chords {
                if taken.iter().any(|other| same_keys(chord, other)) {
                    continue;
                }
                let call = CommandCall {
                    id: command.id.clone(),
                    target: target.clone(),
                };
                if let Err(reason) = check(&call, commands) {
                    self.skipped_defaults.push(SkippedBinding {
                        entry: format!("\"{}\"", chord.label()),
                        reason,
                    });
                    continue;
                }
                self.hints.push((call.clone(), *chord));
                let shared = defaults
                    .iter_mut()
                    .find(|(other, _)| same_keys(chord, other));
                match shared {
                    Some((_, calls)) => calls.push(call),
                    None => defaults.push((*chord, vec![call])),
                }
            }
        }
        self.bindings.extend(defaults);
    }

    /// Each chord in effect with its call. Of several that do the same, the first is the one to
    /// show.
    pub(super) fn hints(&self) -> impl Iterator<Item = (&CommandCall, Chord)> {
        self.hints.iter().map(|(call, chord)| (call, *chord))
    }

    pub(super) fn resolve(&self, ev: &KeyEvent, tx: &Tx) -> Option<(Chord, &[CommandCall])> {
        let exact = |chord: &Chord| chord.matches_tx(ev, tx);
        let shifted = |chord: &Chord| is_shifted_digit(chord, ev, tx);
        self.bindings
            .iter()
            .find(|(chord, _)| exact(chord))
            .or_else(|| self.bindings.iter().find(|(chord, _)| shifted(chord)))
            .map(|(chord, calls)| (*chord, calls.as_slice()))
    }
}

/// Whether a chord holds no modifier but Shift, so that a text field types it.
pub(crate) fn is_plain(chord: &Chord) -> bool {
    let mods = chord.mods_on(KeyPlatform::current());
    mods.iter().all(|modifier| *modifier == ChordMod::Shift)
}

fn parse(entry: &str, value: &Value) -> Result<Binding, SkipReason> {
    let chord = entry.parse::<Chord>().map_err(|_| SkipReason::Chord)?;
    let call = match value {
        Value::Null => None,
        Value::String(call) => Some(CommandCall::from(call.as_str())),
        _ => return Err(SkipReason::Value(json_type(value))),
    };
    if let Some(call) = &call {
        if call.id.0.is_empty() {
            return Err(SkipReason::Value(json_type(value)));
        }
        if call.target.as_deref() == Some("") {
            let id = call.id.to_string();
            return Err(if is_id_like(&id) {
                SkipReason::EmptyTarget(id)
            } else {
                SkipReason::Value(json_type(value))
            });
        }
    }
    Ok(Binding {
        entry: entry.to_owned(),
        chord,
        call,
    })
}

/// Whether `call` fits a registered command.
fn check(call: &CommandCall, commands: &Registry<Command>) -> Result<(), SkipReason> {
    let id = call.id.to_string();
    let Some(command) = commands.get(&id) else {
        let shown = is_id_like(&id) && call.target.as_deref().is_none_or(is_id_like);
        return Err(if shown {
            SkipReason::UnknownCommand(id)
        } else {
            SkipReason::Value("a string")
        });
    };
    match (&command.run, &call.target) {
        (Run::App(_), Some(target)) if !target.is_empty() && names_page_item(commands, call) => {
            Ok(())
        }
        (Run::App(_) | Run::Page(PageTarget::None), Some(_)) => Err(SkipReason::TakesNoTarget(id)),
        (
            Run::On {
                default: Some(_), ..
            },
            None,
        ) => Ok(()),
        (Run::On { .. }, None) if page_target(commands, &call.id) == Some(PageTarget::Optional) => {
            Ok(())
        }
        (Run::On { .. } | Run::Page(PageTarget::Required), None) => {
            Err(SkipReason::NeedsTarget(id))
        }
        (_, Some(target)) if target.is_empty() => Err(SkipReason::EmptyTarget(id)),
        (_, Some(target))
            if command
                .target_form
                .as_ref()
                .is_some_and(|reads| !reads(target)) =>
        {
            let target = target.clone();
            Err(SkipReason::Target { id, target })
        }
        _ => Ok(()),
    }
}

fn same_keys(a: &Chord, b: &Chord) -> bool {
    a.same_keys(b, KeyPlatform::current())
}

/// Whether `ev` types the digit of `chord` with Shift, as the digit row of a French keyboard does.
fn is_shifted_digit(chord: &Chord, ev: &KeyEvent, tx: &Tx) -> bool {
    matches!(chord.key(), ChordKey::Char(c) if c.is_ascii_digit())
        && ev.mods.shift
        && !chord.has(ChordMod::Shift)
        && tx.key_base().is_some_and(|base| !base.is_ascii_digit())
        && chord.with(ChordMod::Shift).matches_tx(ev, tx)
}
