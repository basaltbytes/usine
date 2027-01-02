//! Generated from `contract.json`, `manifest.json`, and `ui.json`. Run `cargo run -p usine-rune-plugin-contract -- --write`.

mod shapes;

use serde::Deserialize;

use crate::{Declaration, DeclaredField, Kind, Module, SlotUse};

pub use shapes::SHAPES;

/// The version of the contract.
pub const VERSION: &str = "0.11";

pub const MODULES: &[Module] = &[
    Module { name: "@usine/desktop", functions: &["definePlugin", "commands.run", "data.overview", "data.projects", "data.onChange", "http.fetch", "state", "toast", "app.route", "app.onRoute", "app.connection", "format.relativeTime", "format.duration", "format.number"] },
    Module { name: "@usine/desktop/ui", functions: &["row", "col", "box", "spacer", "text", "rich", "each", "virtualList", "icon", "pill", "status", "heading", "callout", "empty", "button", "iconButton", "link", "table", "markdown", "code", "diff", "meter", "sparkline", "bars", "elapsed", "relativeTime", "switch"] },
    Module { name: "@usine/desktop/init", functions: &["addCommand", "addEntry", "addPage", "bindKey"] },
];

pub const TONES: &[&str] = &["neutral", "good", "waiting", "attention", "bad"];

pub const ICONS: &[&str] = &["alert", "archive", "bell", "board", "book", "chart", "check", "circle", "clock", "code", "conversations", "external", "eye", "folder", "gear", "git-branch", "git-commit", "history", "info", "issue", "key", "layers", "link", "loops", "overview", "pause", "play", "plug", "pull-request", "refresh", "robot", "search", "server", "shield", "sparkles", "tag", "tasks", "terminal", "user", "users"];

pub const COLORS: &[&str] = &["sunken", "panel", "canvas", "surface", "surface-hover", "surface-active", "text", "text-secondary", "text-muted", "text-faint", "ink-on-accent", "accent", "info", "run-active", "run-waiting", "needs-you", "run-failed", "run-succeeded", "run-canceled", "warning", "border-subtle", "border-input", "border-strong", "border-overlay", "hover-subtle", "hover-strong", "overlay-scrim", "shadow", "note-fill", "brand-tile-bg", "chart-series-1", "chart-series-2", "chart-series-3", "chart-series-4", "chart-series-5", "chart-series-6"];

pub const TEXT_STYLES: &[&str] = &["heading-xl", "heading-lg", "document", "body", "body-medium", "body-sm", "ui", "ui-medium", "small", "small-medium", "mono-md", "mono-sm", "mono-table", "tabular-sm", "tabular-ui"];

pub const ROLES: &[&str] = &["alert", "article", "blockquote", "button", "cell", "code", "columnheader", "figure", "grid", "gridcell", "group", "heading", "image", "link", "list", "listitem", "note", "paragraph", "region", "row", "rowheader", "separator", "status", "table", "text"];

pub const SLOTS: &[(&str, SlotUse)] = &[
    ("sidebar", SlotUse::Shape("rows")),
    ("sidebar.bottom", SlotUse::Closed("not yet")),
    ("status_bar", SlotUse::Shape("status")),
    ("inspector.agent", SlotUse::Shape("view")),
    ("inspector.worker", SlotUse::Shape("view")),
    ("overview", SlotUse::Shape("view")),
    ("app_settings", SlotUse::Closed("not yet")),
    ("menu_bar", SlotUse::Closed("not yet")),
];

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct EntryDeclaration {
    /// The entry's name, which the app puts after the plugin's own.
    pub id: String,
    /// Where the entry shows, lowest first.
    pub position: Option<u16>,
}

pub static ENTRY_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "position", kind: Kind::Position, optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct SectionDeclaration {
    /// The section's name, which the app puts after the plugin's own.
    pub id: String,
    /// The heading of the section.
    pub title: String,
    /// Where the section shows, lowest first.
    pub position: Option<u16>,
}

pub static SECTION_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "title", kind: Kind::Text, optional: false },
        DeclaredField { name: "position", kind: Kind::Position, optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct CardDeclaration {
    /// The card's name, which the app puts after the plugin's own.
    pub id: String,
    /// The heading over the card.
    pub title: String,
    /// Where the card shows, lowest first.
    pub position: Option<u16>,
}

pub static CARD_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "title", kind: Kind::Text, optional: false },
        DeclaredField { name: "position", kind: Kind::Position, optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct SlotDeclarations {
    /// The sections that the plugin adds to the sidebar.
    #[serde(default)]
    pub sidebar: Vec<SectionDeclaration>,
    /// The entries that the plugin adds to the status bar.
    #[serde(default)]
    pub status_bar: Vec<EntryDeclaration>,
    /// The sections that the plugin adds to the inspector of an agent.
    #[serde(rename = "inspector.agent")]
    #[serde(default)]
    pub inspector_agent: Vec<SectionDeclaration>,
    /// The sections that the plugin adds to the inspector of a worker.
    #[serde(rename = "inspector.worker")]
    #[serde(default)]
    pub inspector_worker: Vec<SectionDeclaration>,
    /// The cards that the plugin adds to the Overview page.
    #[serde(default)]
    pub overview: Vec<CardDeclaration>,
}

pub static SLOT_DECLARATIONS: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "sidebar", kind: Kind::List(&SECTION_DECLARATION), optional: true },
        DeclaredField { name: "status_bar", kind: Kind::List(&ENTRY_DECLARATION), optional: true },
        DeclaredField { name: "inspector.agent", kind: Kind::List(&SECTION_DECLARATION), optional: true },
        DeclaredField { name: "inspector.worker", kind: Kind::List(&SECTION_DECLARATION), optional: true },
        DeclaredField { name: "overview", kind: Kind::List(&CARD_DECLARATION), optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct CommandDeclaration {
    /// The command's name, which the app puts after the plugin's own.
    pub id: String,
    /// What the palette shows.
    pub title: String,
    /// A default key chord, such as `mod+shift+u`.
    pub key: Option<String>,
}

pub static COMMAND_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "title", kind: Kind::Text, optional: false },
        DeclaredField { name: "key", kind: Kind::Text, optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct PageDeclaration {
    /// The page's name, which the app puts after the plugin's own. `page.open:<plugin>.<id>` opens the page.
    pub id: String,
    /// The heading of the page.
    pub title: String,
    /// The icon in the palette and on the tab. The names are those of `ui.icon`.
    pub icon: String,
}

pub static PAGE_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "title", kind: Kind::Text, optional: false },
        DeclaredField { name: "icon", kind: Kind::Icon, optional: false },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct Contributes {
    /// The commands that the plugin adds to the palette.
    #[serde(default)]
    pub commands: Vec<CommandDeclaration>,
    /// What the plugin adds to each place of the window.
    #[serde(default)]
    pub slots: SlotDeclarations,
    /// The pages that the plugin adds to the app. At most 32.
    #[serde(default)]
    pub pages: Vec<PageDeclaration>,
}

pub static CONTRIBUTES: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "commands", kind: Kind::List(&COMMAND_DECLARATION), optional: true },
        DeclaredField { name: "slots", kind: Kind::Object(&SLOT_DECLARATIONS), optional: true },
        DeclaredField { name: "pages", kind: Kind::List(&PAGE_DECLARATION), optional: true },
    ],
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct HostDeclaration {
    /// A lowercase host name, such as `ci.example.com`, or `*.` and a name for every host below it, such as `*.example.com`. It has no scheme, port, or path. Every port is allowed.
    pub host: String,
    /// Which methods the host is for: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, or `DELETE`. `GET` and `HEAD` unless set.
    #[serde(default)]
    pub methods: Vec<String>,
}

pub static HOST_DECLARATION: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "host", kind: Kind::Host, optional: false },
        DeclaredField { name: "methods", kind: Kind::Methods, optional: true },
    ],
};

/// What `plugin.json` holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct Manifest {
    /// The JSON schema that an editor checks the file with.
    #[serde(rename = "$schema")]
    pub schema: Option<String>,
    /// The name of the plugin's folder.
    pub id: String,
    /// What the app calls the plugin.
    pub name: String,
    /// The version that shows beside the name.
    pub version: String,
    /// The version of the contract that the plugin is made for.
    pub contract: String,
    /// What the plugin adds to the app.
    #[serde(default)]
    pub contributes: Contributes,
    /// The hosts for the requests of the plugin, at most 32. An item can also be a text with only the host. In this version, plugins can't send requests.
    #[serde(default)]
    pub egress: Vec<HostDeclaration>,
}

pub static MANIFEST: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "$schema", kind: Kind::Text, optional: true },
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "name", kind: Kind::Text, optional: false },
        DeclaredField { name: "version", kind: Kind::Text, optional: false },
        DeclaredField { name: "contract", kind: Kind::Text, optional: false },
        DeclaredField { name: "contributes", kind: Kind::Object(&CONTRIBUTES), optional: true },
        DeclaredField { name: "egress", kind: Kind::Hosts(&HOST_DECLARATION), optional: true },
    ],
};
