//! The names of commands, and calls of them with a target.

use std::borrow::Cow;
use std::fmt;

/// A command's name, in the form `area.verb`.
///
/// A script puts its own name in place of the area, as in `acme.sync`, so that two scripts don't
/// cover each other's commands. IDs of slot entries follow the same rule.
///
/// To replace a command of the app, a script registers one with the app's ID. Each control, key,
/// and palette row of the app's command then runs the script's with the target it has, which a
/// command made with [`Command::new`](super::Command::new) ignores.
///
/// The name can't hold a colon, which starts the target in `config.json`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandId(pub(super) Cow<'static, str>);

/// A command ID that is empty or holds a colon.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvalidCommandId(String);

impl fmt::Display for InvalidCommandId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "invalid command ID \"{}\": use a name without a colon",
            self.0
        )
    }
}

impl std::error::Error for InvalidCommandId {}

impl CommandId {
    /// The ID of a constant. Use `CommandId::try_from` for a name that is read at run time.
    ///
    /// # Panics
    ///
    /// When the name is empty or holds a colon. In a constant, that is a compile error.
    pub const fn new(id: &'static str) -> Self {
        assert!(is_command_id(id), "a command ID is a name without a colon");
        Self(Cow::Borrowed(id))
    }

    /// The part before the first dot.
    pub(crate) fn area(&self) -> &str {
        self.0.split('.').next().unwrap_or_default()
    }

    /// This command on one item of a list, such as the lane that a task moves to.
    pub fn on(self, target: impl Into<String>) -> CommandCall {
        CommandCall {
            id: self,
            target: Some(target.into()),
        }
    }
}

const fn is_command_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b':' {
            return false;
        }
        i += 1;
    }
    !bytes.is_empty()
}

impl TryFrom<String> for CommandId {
    type Error = InvalidCommandId;

    fn try_from(id: String) -> Result<Self, InvalidCommandId> {
        if is_command_id(&id) {
            Ok(Self(Cow::Owned(id)))
        } else {
            Err(InvalidCommandId(id))
        }
    }
}

impl fmt::Display for CommandId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A command and what it acts on, written `task.move:ready`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandCall {
    pub id: CommandId,
    pub target: Option<String>,
}

impl From<CommandId> for CommandCall {
    fn from(id: CommandId) -> Self {
        Self { id, target: None }
    }
}

/// Reads the form that `config.json` uses. The keymap reports an empty ID or target.
impl From<&str> for CommandCall {
    fn from(call: &str) -> Self {
        let (id, target) = match call.split_once(':') {
            Some((id, target)) => (id, Some(target.to_owned())),
            None => (call, None),
        };
        Self {
            id: CommandId(Cow::Owned(id.to_owned())),
            target,
        }
    }
}

impl fmt::Display for CommandCall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.id.fmt(f)?;
        match &self.target {
            Some(target) => write!(f, ":{target}"),
            None => Ok(()),
        }
    }
}
