//! What scripts of the desktop app can import, declare, and read.
//!
//! `contract.json` is the source, with `manifest.json` for the fields of `plugin.json` and `ui.json`
//! for the properties of the nodes that a card draws.
//! `cargo run -p usine-rune-plugin-contract -- --write` writes the files that follow from them, and
//! `--check` fails when one differs.

pub mod generate;
#[rustfmt::skip]
mod generated;

pub use generated::*;

/// The modules of a script, for an editor.
pub const TYPES: &str = include_str!("../usine.d.ts");

/// The JSON schema of `plugin.json`, for an editor.
pub const SCHEMA: &str = include_str!("../usine.schema.json");

/// A module that a script can import.
#[derive(Debug)]
pub struct Module {
    pub name: &'static str,
    /// `commands.run` is the function `run` of the export `commands`.
    pub functions: &'static [&'static str],
}

/// The fields of an object that a script reads or returns.
#[derive(Debug)]
pub struct Shape {
    pub name: &'static str,
    pub fields: &'static [Field],
}

#[derive(Debug)]
pub struct Field {
    pub name: &'static str,
    pub optional: bool,
}

impl Shape {
    pub fn has(&self, field: &str) -> bool {
        self.fields.iter().any(|known| known.name == field)
    }
}

/// What scripts can do with a slot of the window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotUse {
    /// A script's entry returns this shape.
    Shape(&'static str),
    /// Why scripts can't add to the slot.
    Closed(&'static str),
}

/// An object of `plugin.json`.
#[derive(Debug)]
pub struct Declaration {
    pub fields: &'static [DeclaredField],
}

#[derive(Debug)]
pub struct DeclaredField {
    pub name: &'static str,
    pub kind: Kind,
    pub optional: bool,
}

#[derive(Debug)]
pub enum Kind {
    Text,
    /// Lowercase letters, digits, and hyphens, after a letter.
    Id,
    /// Where an entry shows in its slot, as a `u16`.
    Position,
    /// One of [`ICONS`].
    Icon,
    /// A lowercase host name, or `*.` and one, of at most [`MAX_HOST_LENGTH`] characters.
    Host,
    /// A list of one or more of [`METHODS`], and at most [`MAX_METHODS`].
    Methods,
    Object(&'static Declaration),
    List(&'static Declaration),
    /// A list of at most [`MAX_HOSTS`] items. Each is the declaration, or a text that stands for one
    /// with only this `host`.
    Hosts(&'static Declaration),
}

/// The methods that a plugin can name for a host.
pub const METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/// The most items of a list of methods.
pub const MAX_METHODS: usize = 100;

/// The most items of a list of hosts.
pub const MAX_HOSTS: usize = 32;

/// The most characters of a host.
pub const MAX_HOST_LENGTH: usize = 253;

/// How scripts can use the slot `name`.
pub fn slot_use(name: &str) -> Option<SlotUse> {
    SLOTS
        .iter()
        .find_map(|(slot, slot_use)| (*slot == name).then_some(*slot_use))
}

pub fn shape(name: &str) -> Option<&'static Shape> {
    SHAPES.iter().find(|shape| shape.name == name)
}
