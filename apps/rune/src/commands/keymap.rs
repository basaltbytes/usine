//! Which chord runs which command: the commands' default chords, then the operator's own.

use std::fmt;

use rune::{Chord, ChordKey, ChordMod, KeyEvent, KeyPlatform, Tx};
use serde_json::Value;

use super::{Command, CommandCall, PageTarget, Run};

/// An entry of the operator's keymap that has no effect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedBinding {
    entry: String,
    reason: SkipReason,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum SkipReason {
    NotAnObject,
    Chord,
    Value,
    UnknownCommand(String),
    NeedsTarget(String),
    TakesNoTarget(String),
}

impl fmt::Display for SkippedBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let entry = &self.entry;
        match &self.reason {
            SkipReason::NotAnObject => write!(f, "\"{entry}\" (not an object)"),
            SkipReason::Chord => write!(f, "\"{entry}\" (unknown key)"),
            SkipReason::Value => write!(f, "\"{entry}\" (not a command ID)"),
            SkipReason::UnknownCommand(id) => write!(f, "\"{entry}\" (no command {id})"),
            SkipReason::NeedsTarget(id) => write!(f, "\"{entry}\" ({id} needs a target)"),
            SkipReason::TakesNoTarget(id) => write!(f, "\"{entry}\" ({id} takes no target)"),
        }
    }
}

struct Override {
    chord: Chord,
    /// `None` unbinds the chord.
    call: Option<CommandCall>,
}

#[derive(Default)]
pub(super) struct Keymap {
    /// Kept whole, so that an entry starts to work when its command is registered.
    overrides: Vec<Override>,
    /// The operator's chords, then the default ones.
    bindings: Vec<(Chord, CommandCall)>,
}

impl Keymap {
    pub(super) fn configure(
        &mut self,
        config: &Value,
        commands: &[Command],
    ) -> Vec<SkippedBinding> {
        self.overrides.clear();
        let mut skipped = Vec::new();
        let mut skip = |entry: &str, reason| {
            skipped.push(SkippedBinding {
                entry: entry.to_owned(),
                reason,
            });
        };
        match config {
            Value::Null => {}
            Value::Object(entries) => {
                for (entry, value) in entries {
                    let Ok(chord) = entry.parse::<Chord>() else {
                        skip(entry, SkipReason::Chord);
                        continue;
                    };
                    let call = match value {
                        Value::Null => None,
                        Value::String(call) => Some(CommandCall::from(call.as_str())),
                        _ => {
                            skip(entry, SkipReason::Value);
                            continue;
                        }
                    };
                    if let Some(Err(reason)) = call.as_ref().map(|call| check(call, commands)) {
                        skip(entry, reason);
                    }
                    self.overrides.push(Override { chord, call });
                }
            }
            _ => skip("keymap", SkipReason::NotAnObject),
        }
        self.rebuild(commands);
        skipped
    }

    pub(super) fn rebuild(&mut self, commands: &[Command]) {
        let mut taken: Vec<Chord> = Vec::new();
        self.bindings.clear();
        // Two spellings can name the same keys, such as mod+k and cmd+k on macOS. The last wins.
        let mut own = Vec::new();
        for Override { chord, call } in self.overrides.iter().rev() {
            let valid = call
                .as_ref()
                .is_none_or(|call| check(call, commands).is_ok());
            if !valid || taken.iter().any(|other| same_keys(chord, other)) {
                continue;
            }
            taken.push(*chord);
            own.extend(call.clone().map(|call| (*chord, call)));
        }
        own.reverse();
        self.bindings = own;
        for command in commands {
            for chord in &command.chords {
                if !taken.iter().any(|other| same_keys(chord, other)) {
                    taken.push(*chord);
                    self.bindings.push((*chord, command.id.clone().into()));
                }
            }
        }
    }

    pub(super) fn chord(&self, call: &CommandCall) -> Option<Chord> {
        let bound = self.bindings.iter().find(|(_, bound)| bound == call);
        bound.map(|(chord, _)| *chord)
    }

    pub(super) fn resolve(&self, ev: &KeyEvent, tx: &Tx) -> Option<(Chord, &CommandCall)> {
        let exact = |chord: &Chord| chord.matches_tx(ev, tx);
        let shifted = |chord: &Chord| is_shifted_digit(chord, ev, tx);
        self.bindings
            .iter()
            .find(|(chord, _)| exact(chord))
            .or_else(|| self.bindings.iter().find(|(chord, _)| shifted(chord)))
            .map(|(chord, call)| (*chord, call))
    }
}

/// Whether a chord holds no modifier but Shift, so that a text field types it.
pub(super) fn is_plain(chord: &Chord) -> bool {
    let mods = chord.mods_on(KeyPlatform::current());
    mods.iter().all(|modifier| *modifier == ChordMod::Shift)
}

fn check(call: &CommandCall, commands: &[Command]) -> Result<(), SkipReason> {
    let id = call.id.to_string();
    let Some(command) = commands.iter().find(|command| command.id == call.id) else {
        return Err(SkipReason::UnknownCommand(id));
    };
    match (&command.run, &call.target) {
        (Run::App(_) | Run::Page(PageTarget::None), Some(_)) => Err(SkipReason::TakesNoTarget(id)),
        (Run::On { .. } | Run::Page(PageTarget::Required), None) => {
            Err(SkipReason::NeedsTarget(id))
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
