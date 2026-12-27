//! The experimental features of the app. The operator turns one on in **Settings**, or under
//! `experimental` in `config.json`.

use std::collections::BTreeMap;

use serde::Serialize;

/// A feature that the operator can turn on before it is ready for everybody. [`FLAGS`] has every
/// one that exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Flag {
    name: &'static str,
    label: &'static str,
    /// Whether it is on while `config.json` doesn't say.
    default: bool,
}

macro_rules! flags {
    ($($(#[$doc:meta])* $flag:ident = $name:literal, $label:literal, $default:literal;)*) => {
        $($(#[$doc])* pub const $flag: Flag = Flag {
            name: $name,
            label: $label,
            default: $default,
        };)*

        /// Every flag, in the order of **Settings**.
        pub const FLAGS: &[Flag] = &[$($flag),*];
    };
}

flags! {
    /// Pages in tabs. While it is off, the window shows one page.
    TABS = "tabs", "Tabs", false;
}

impl Flag {
    pub fn named(name: &str) -> Option<Self> {
        FLAGS.iter().find(|flag| flag.name == name).copied()
    }

    /// Its key under `experimental` in `config.json`.
    pub fn name(self) -> &'static str {
        self.name
    }

    /// What **Settings** calls it.
    pub fn label(self) -> &'static str {
        self.label
    }
}

/// The flags that `config.json` turns on or off.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Experimental(BTreeMap<&'static str, bool>);

impl Experimental {
    pub fn is_on(&self, flag: Flag) -> bool {
        self.0.get(flag.name).copied().unwrap_or(flag.default)
    }

    pub fn set(&mut self, flag: Flag, on: bool) {
        self.0.insert(flag.name, on);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}
