//! Which chord runs which command: the operator's own bindings, then those that code sets, then
//! the commands' default chords, which several commands can share.

use std::fmt;

use rune::{Chord, ChordKey, ChordMod, KeyEvent, KeyPlatform, Tx};
use serde_json::Value;
use usine_rune_core::config::{Experimental, is_id_like};

use super::{
    Command, CommandCall, CommandId, Commands, PageTarget, Run, TargetError, names_page_item,
    page_target,
};
use crate::registry::{Owner, Registry};

/// A key binding that has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedBinding {
    /// The entry in quotes, or its place in the file.
    entry: String,
    reason: SkipReason,
}

/// The key bindings that worked until an experimental feature was turned off.
#[must_use]
pub(crate) struct StoppedBindings {
    /// Those of the operator's `keymap`.
    pub keymap: Vec<SkippedBinding>,
    /// Those of scripts, each with the ID of its script.
    pub scripts: Vec<(String, SkippedBinding)>,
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
    /// The experimental feature of the command is off. Holds why the command is refused.
    Off(&'static str),
    EmptyTarget(String),
    Target {
        id: String,
        target: String,
    },
}

impl Commands {
    pub(super) fn rebuild_keymap(&mut self) {
        self.keymap.rebuild(&self.registered, &self.experimental);
    }

    /// Binds a chord to a command from code. The binding goes before the default chords and an
    /// earlier binding of the same chord, and after the operator's own `keymap`. It can name a
    /// command that is registered later.
    pub fn bind(&mut self, owner: Owner, chord: Chord, call: impl Into<CommandCall>) {
        self.keymap.bind(owner, chord, Some(call.into()));
        self.rebuild_keymap();
    }

    /// Takes a chord from the default command and from an earlier binding, so that no command
    /// has it. It ranks as a binding from [`Self::bind`], and [`Self::unbind`] removes it.
    pub fn free(&mut self, owner: Owner, chord: Chord) {
        self.keymap.bind(owner, chord, None);
        self.rebuild_keymap();
    }

    /// Removes a binding of `owner`, and puts back what the chord ran before it.
    pub fn unbind(&mut self, owner: &Owner, chord: &Chord) {
        self.keymap.unbind(owner, chord);
        self.rebuild_keymap();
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
        self.rebuild_keymap();
    }

    /// Applies the `keymap` object of `config.json` over the default chords and the bindings from
    /// code. Returns the entries that no command could make valid. [`Self::unresolved`] names the
    /// others that have no effect.
    pub fn set_keymap(&mut self, config: &Value) -> Vec<SkippedBinding> {
        self.keymap
            .configure(config, &self.registered, &self.experimental)
    }

    /// The operator's bindings that don't fit the commands registered now. Each starts to work
    /// when a command that fits it is registered.
    pub fn unresolved(&self) -> Vec<SkippedBinding> {
        self.keymap.unresolved(&self.registered, &self.experimental)
    }

    /// The bindings from code and the default chords that have no effect, and that the operator
    /// didn't override.
    pub fn unresolved_in_code(&self) -> Vec<SkippedBinding> {
        self.keymap
            .unresolved_in_code(&self.registered, &self.experimental)
    }
}

impl Commands {
    /// The scripts with a binding whose command belongs to an experimental feature that is off.
    pub(crate) fn refused_in_scripts(&self) -> Vec<(String, SkippedBinding)> {
        let off = |(script, binding): (&str, &Binding)| {
            let skipped = binding.skipped(&self.registered, &self.experimental)?;
            matches!(skipped.reason, SkipReason::Off(_)).then(|| (script.to_owned(), skipped))
        };
        self.keymap.of_scripts().filter_map(off).collect()
    }

    /// The keys that scripts bind to a command that isn't registered: the script, the chord, and
    /// the command.
    pub(crate) fn unknown_in_scripts(&self) -> Vec<(String, Chord, CommandId)> {
        let unknown = |(script, binding): (&str, &Binding)| {
            let id = &binding.call.as_ref()?.id;
            let is_unknown = self.get(id).is_none();
            is_unknown.then(|| (script.to_owned(), binding.chord, id.clone()))
        };
        self.keymap.of_scripts().filter_map(unknown).collect()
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
            SkipReason::Off(reason) => write!(f, "{entry} ({reason})"),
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

#[derive(Clone)]
pub(super) struct DefaultChord {
    chord: Chord,
    target: Option<String>,
    shown: ShownKey,
}

/// When hints show a default chord that an earlier command has too.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ShownKey {
    Always,
    /// While no earlier command takes it. See [`Command::chord_if_free`].
    IfFree,
}

impl Command {
    /// Adds a default chord. Hints show the first one. On a command that needs a target, use
    /// [`Self::chord_on`]: this chord is skipped, and stays free for other commands.
    pub fn chord(self, chord: Chord) -> Self {
        self.with_chord(chord, None, ShownKey::Always)
    }

    /// Adds a default chord for a command whose author can't know which commands of the app have
    /// it. While a command that was registered earlier takes the chord, hints don't show it here.
    pub fn chord_if_free(self, chord: Chord) -> Self {
        self.with_chord(chord, None, ShownKey::IfFree)
    }

    /// Adds a default chord that runs the command on `target`.
    pub fn chord_on(self, chord: Chord, target: impl Into<String>) -> Self {
        self.with_chord(chord, Some(target.into()), ShownKey::Always)
    }

    fn with_chord(mut self, chord: Chord, target: Option<String>, shown: ShownKey) -> Self {
        self.chords.push(DefaultChord {
            chord,
            target,
            shown,
        });
        self
    }
}

/// A chord in effect for a command, for the controls that show it.
pub(super) struct Hint {
    pub call: CommandCall,
    pub chord: Chord,
    /// The commands that take the chord before this one while they can run. Empty unless the
    /// command has the chord only [if it's free](Command::chord_if_free).
    pub after: Vec<CommandCall>,
}

struct Binding {
    /// As its author wrote it, or the label of a chord from code.
    entry: String,
    chord: Chord,
    /// `None` frees the chord: no key that comes after this binding runs a command.
    call: Option<CommandCall>,
}

impl Binding {
    fn skipped(
        &self,
        commands: &Registry<Command>,
        flags: &Experimental,
    ) -> Option<SkippedBinding> {
        let reason = check(self.call.as_ref()?, commands, flags).err()?;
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
    hints: Vec<Hint>,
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
        flags: &Experimental,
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
        self.rebuild(commands, flags);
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

    /// The bindings of scripts, each with the ID of its script.
    fn of_scripts(&self) -> impl Iterator<Item = (&str, &Binding)> {
        self.code.iter().filter_map(|(owner, binding)| match owner {
            Owner::Script(id) => Some((id.as_str(), binding)),
            Owner::App => None,
        })
    }

    pub(super) fn unresolved(
        &self,
        commands: &Registry<Command>,
        flags: &Experimental,
    ) -> Vec<SkippedBinding> {
        let operator = self.operator.iter();
        operator
            .filter_map(|b| b.skipped(commands, flags))
            .collect()
    }

    pub(super) fn unresolved_in_code(
        &self,
        commands: &Registry<Command>,
        flags: &Experimental,
    ) -> Vec<SkippedBinding> {
        let code = self.code.iter();
        let code = code.filter_map(|(_, b)| b.skipped(commands, flags));
        code.chain(self.skipped_defaults.iter().cloned()).collect()
    }

    pub(super) fn rebuild(&mut self, commands: &Registry<Command>, flags: &Experimental) {
        self.revision += 1;
        let mut taken: Vec<Chord> = Vec::new();
        let mut layer = |bindings: &mut dyn DoubleEndedIterator<Item = &Binding>| {
            let mut own = Vec::new();
            // Two spellings can name the same keys, such as mod+k and cmd+k on macOS. The last wins.
            for binding in bindings.rev() {
                let valid = binding.skipped(commands, flags).is_none();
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
            .flat_map(|(chord, calls)| {
                calls.iter().map(|call| Hint {
                    call: call.clone(),
                    chord: *chord,
                    after: Vec::new(),
                })
            })
            .collect();

        self.skipped_defaults.clear();
        let mut defaults: Vec<(Chord, Vec<CommandCall>)> = Vec::new();
        let on = commands.by_registration();
        for command in on.filter(|command| command.refusal(flags).is_none()) {
            for DefaultChord {
                chord,
                target,
                shown,
            } in &command.chords
            {
                if taken.iter().any(|other| same_keys(chord, other)) {
                    continue;
                }
                let call = CommandCall {
                    id: command.id.clone(),
                    target: target.clone(),
                };
                if let Err(reason) = check(&call, commands, flags) {
                    self.skipped_defaults.push(SkippedBinding {
                        entry: format!("\"{}\"", chord.label()),
                        reason,
                    });
                    continue;
                }
                let shared = defaults
                    .iter_mut()
                    .find(|(other, _)| same_keys(chord, other));
                let earlier = shared.as_ref().filter(|_| *shown == ShownKey::IfFree);
                self.hints.push(Hint {
                    call: call.clone(),
                    chord: *chord,
                    after: earlier.map(|(_, calls)| calls.clone()).unwrap_or_default(),
                });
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
    pub(super) fn hints(&self) -> &[Hint] {
        &self.hints
    }

    /// Whether a hint shows only while an earlier command leaves its chord free.
    pub(super) fn has_conditional_hints(&self) -> bool {
        self.hints.iter().any(|hint| !hint.after.is_empty())
    }

    /// The commands that `chord` runs, in the order to try them.
    pub(super) fn on(&self, chord: &Chord) -> &[CommandCall] {
        let mut bindings = self.bindings.iter();
        let bound = bindings.find(|(other, _)| same_keys(chord, other));
        bound.map_or(&[], |(_, calls)| calls)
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
fn check(
    call: &CommandCall,
    commands: &Registry<Command>,
    flags: &Experimental,
) -> Result<(), SkipReason> {
    let id = call.id.to_string();
    let Some(command) = commands.get(&id) else {
        let shown = is_id_like(&id) && call.target.as_deref().is_none_or(is_id_like);
        return Err(if shown {
            SkipReason::UnknownCommand(id)
        } else {
            SkipReason::Value("a string")
        });
    };
    if let Some(reason) = command.refusal(flags) {
        return Err(SkipReason::Off(reason));
    }
    // A command that covers one of a page takes what that one takes.
    let covers = match (&command.run, call.target.as_deref()) {
        (Run::App(_), Some(target)) => !target.is_empty() && names_page_item(commands, call),
        (Run::On { .. }, None) => page_target(commands, &call.id) == Some(PageTarget::Optional),
        _ => false,
    };
    if covers {
        return Ok(());
    }
    command
        .check_target(call.target.as_deref())
        .map_err(|error| match error {
            TargetError::Missing => SkipReason::NeedsTarget(id),
            TargetError::Unexpected => SkipReason::TakesNoTarget(id),
            TargetError::Empty => SkipReason::EmptyTarget(id),
            TargetError::Malformed => SkipReason::Target {
                id,
                target: call.target.clone().unwrap_or_default(),
            },
        })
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
