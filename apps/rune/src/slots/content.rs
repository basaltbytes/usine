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

/// What a status bar item does in a window that is too narrow for all of them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum InNarrowBar {
    /// Keeps its width. When the items that do need more than the whole bar, it scrolls with them.
    #[default]
    Scrolls,
    /// Keeps its width and its place in sight.
    Stays,
    /// Gives up its end, and then its place. Every item of a script does, so that those of the app
    /// show whole.
    GivesWay,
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
    pub(crate) in_narrow_bar: InNarrowBar,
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
            in_narrow_bar: InNarrowBar::default(),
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

    pub(crate) fn in_narrow_bar(mut self, does: InNarrowBar) -> Self {
        self.in_narrow_bar = does;
        self
    }
}

/// The section of **App settings** that holds a row.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SettingSection {
    #[default]
    General,
    Supervisor,
    Experimental,
}

impl SettingSection {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::General => "General",
            Self::Supervisor => "Supervisor",
            Self::Experimental => "Experimental",
        }
    }

    /// The key of the section on the page.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::General => "app-settings-section-general",
            Self::Supervisor => "app-settings-section-supervisor",
            Self::Experimental => "app-settings-section-experimental",
        }
    }
}

/// One row of **App settings**.
pub struct SettingRow {
    pub(crate) section: SettingSection,
    pub(crate) row: El,
    pub(crate) floating: Vec<El>,
}

impl SettingRow {
    pub fn new(row: El) -> Self {
        Self {
            section: SettingSection::default(),
            row,
            floating: Vec::new(),
        }
    }

    /// Puts the row in another section than **General**.
    pub fn section(mut self, section: SettingSection) -> Self {
        self.section = section;
        self
    }

    /// What the row shows over the page, such as the open list of a select.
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
