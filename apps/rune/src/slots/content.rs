//! What the entries of the slots hold.

use rune::{El, Icon};

use crate::commands::CommandCall;

/// What a status bar item says about the state of things, as a color.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tone {
    #[default]
    Neutral,
    Good,
    Waiting,
    /// Something waits for the operator.
    Attention,
    Bad,
}

/// What shows before the text of a status bar item.
#[derive(Clone, Copy, Debug)]
pub enum Mark {
    Dot(Tone),
    Icon(&'static Icon),
    /// One bar for each unit of a small capacity.
    Meter {
        used: u64,
        capacity: u64,
    },
}

/// One item of the status bar. The bar draws it, so every item has the same look.
#[derive(Clone, Debug)]
pub struct StatusItem {
    pub(crate) text: String,
    pub(crate) detail: Option<String>,
    pub(crate) mark: Option<Mark>,
    pub(crate) tone: Tone,
    pub(crate) label: Option<String>,
    pub(crate) tooltip: Option<String>,
    pub(crate) opens_chooser: bool,
    pub(crate) press: Option<CommandCall>,
    /// See [`Self::gives_way`].
    pub(crate) gives_way: bool,
}

impl StatusItem {
    pub fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            detail: None,
            mark: None,
            tone: Tone::default(),
            label: None,
            tooltip: None,
            opens_chooser: false,
            press: None,
            gives_way: false,
        }
    }

    /// Muted text after the item's own.
    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn mark(mut self, mark: Mark) -> Self {
        self.mark = Some(mark);
        self
    }

    /// Colors the text.
    pub fn tone(mut self, tone: Tone) -> Self {
        self.tone = tone;
        self
    }

    /// What assistive technology reads in place of the text.
    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn tooltip(mut self, tooltip: impl Into<String>) -> Self {
        self.tooltip = Some(tooltip.into());
        self
    }

    /// Shows that a press opens a list to choose from.
    pub fn opens_chooser(mut self) -> Self {
        self.opens_chooser = true;
        self
    }

    /// Runs a command on a press. Without one, the item only informs.
    pub fn on_press(mut self, command: impl Into<CommandCall>) -> Self {
        self.press = Some(command.into());
        self
    }

    /// Lets the item give up its end in a narrow window, and then its place. Every item of a script
    /// does, so that those of the app show whole.
    pub(crate) fn gives_way(mut self) -> Self {
        self.gives_way = true;
        self
    }
}

/// One row of the Settings dialog.
pub struct SettingRow {
    pub(crate) row: El,
    pub(crate) floating: Vec<El>,
}

impl SettingRow {
    pub fn new(row: El) -> Self {
        Self {
            row,
            floating: Vec::new(),
        }
    }

    /// What the row shows over the dialog, such as the open list of a select.
    pub fn floating(mut self, layers: Vec<El>) -> Self {
        self.floating = layers;
        self
    }
}

/// One group of properties in an inspector. The inspector draws its title and its separators.
pub struct InspectorSection {
    pub(crate) title: Option<String>,
    pub(crate) action: Option<El>,
    pub(crate) body: El,
}

impl InspectorSection {
    pub fn new(body: El) -> Self {
        Self {
            title: None,
            action: None,
            body,
        }
    }

    pub fn title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    /// A control at the end of the title's line.
    pub fn action(mut self, action: Option<El>) -> Self {
        self.action = action;
        self
    }
}
