//! Generated from `contract.json`. Run `cargo run -p usine-rune-plugin-contract -- --write`.

use serde::Deserialize;

use crate::{Declaration, DeclaredField, Field, Kind, Module, Shape, SlotUse};

/// The version of the contract.
pub const VERSION: &str = "0.1";

pub const MODULES: &[Module] = &[
    Module { name: "@usine/desktop", functions: &["definePlugin", "commands.run", "data.overview", "data.projects", "data.onChange", "toast", "app.route", "app.onRoute", "app.connection", "format.relativeTime", "format.duration", "format.number"] },
    Module { name: "@usine/desktop/init", functions: &["addCommand", "addEntry", "bindKey"] },
];

pub const SHAPES: &[Shape] = &[
    Shape {
        name: "RunResult",
        fields: &[
            Field { name: "ran", optional: false },
            Field { name: "reason", optional: false },
        ],
    },
    Shape {
        name: "Item",
        fields: &[
            Field { name: "number", optional: false },
            Field { name: "title", optional: false },
            Field { name: "url", optional: false },
        ],
    },
    Shape {
        name: "Need",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "kind", optional: false },
            Field { name: "title", optional: false },
            Field { name: "summary", optional: false },
            Field { name: "projects", optional: false },
            Field { name: "runId", optional: false },
        ],
    },
    Shape {
        name: "Run",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "loop", optional: false },
            Field { name: "agent", optional: false },
            Field { name: "repository", optional: false },
            Field { name: "project", optional: false },
            Field { name: "state", optional: false },
            Field { name: "startedAt", optional: false },
            Field { name: "endedAt", optional: false },
            Field { name: "item", optional: false },
        ],
    },
    Shape {
        name: "Stalled",
        fields: &[
            Field { name: "loop", optional: false },
            Field { name: "repository", optional: false },
            Field { name: "reason", optional: false },
            Field { name: "item", optional: false },
        ],
    },
    Shape {
        name: "Worker",
        fields: &[
            Field { name: "name", optional: false },
            Field { name: "used", optional: false },
            Field { name: "capacity", optional: false },
            Field { name: "paused", optional: false },
        ],
    },
    Shape {
        name: "Overview",
        fields: &[
            Field { name: "needs", optional: false },
            Field { name: "running", optional: false },
            Field { name: "recentRuns", optional: false },
            Field { name: "stalled", optional: false },
            Field { name: "workers", optional: false },
        ],
    },
    Shape {
        name: "Project",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "name", optional: false },
            Field { name: "repositories", optional: false },
        ],
    },
    Shape {
        name: "Route",
        fields: &[
            Field { name: "page", optional: false },
            Field { name: "project", optional: false },
        ],
    },
    Shape {
        name: "Connection",
        fields: &[
            Field { name: "name", optional: false },
            Field { name: "url", optional: false },
        ],
    },
    Shape {
        name: "Meter",
        fields: &[
            Field { name: "used", optional: false },
            Field { name: "capacity", optional: false },
        ],
    },
    Shape {
        name: "StatusItem",
        fields: &[
            Field { name: "text", optional: false },
            Field { name: "detail", optional: true },
            Field { name: "icon", optional: true },
            Field { name: "dot", optional: true },
            Field { name: "meter", optional: true },
            Field { name: "tone", optional: true },
            Field { name: "label", optional: true },
            Field { name: "tooltip", optional: true },
            Field { name: "command", optional: true },
            Field { name: "target", optional: true },
        ],
    },
    Shape {
        name: "Plugin",
        fields: &[
            Field { name: "commands", optional: true },
            Field { name: "slots", optional: true },
        ],
    },
    Shape {
        name: "InitCommand",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "key", optional: true },
            Field { name: "run", optional: false },
        ],
    },
    Shape {
        name: "InitEntry",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "position", optional: true },
            Field { name: "show", optional: false },
        ],
    },
];

pub const TONES: &[&str] = &["neutral", "good", "waiting", "attention", "bad"];

pub const ICONS: &[&str] = &["alert", "archive", "bell", "board", "book", "chart", "check", "circle", "clock", "code", "conversations", "external", "eye", "folder", "gear", "git-branch", "git-commit", "history", "info", "issue", "key", "layers", "link", "loops", "overview", "pause", "play", "plug", "pull-request", "refresh", "robot", "search", "server", "shield", "sparkles", "tag", "tasks", "terminal", "user", "users"];

pub const SLOTS: &[(&str, SlotUse)] = &[
    ("sidebar", SlotUse::Closed("not yet")),
    ("status_bar", SlotUse::Shape("status")),
    ("inspector.agent", SlotUse::Closed("not yet")),
    ("inspector.worker", SlotUse::Closed("not yet")),
    ("overview", SlotUse::Closed("not yet")),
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
pub struct SlotDeclarations {
    #[serde(default)]
    pub status_bar: Vec<EntryDeclaration>,
}

pub static SLOT_DECLARATIONS: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "status_bar", kind: Kind::List(&ENTRY_DECLARATION), optional: true },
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
pub struct Contributes {
    #[serde(default)]
    pub commands: Vec<CommandDeclaration>,
    #[serde(default)]
    pub slots: SlotDeclarations,
}

pub static CONTRIBUTES: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "commands", kind: Kind::List(&COMMAND_DECLARATION), optional: true },
        DeclaredField { name: "slots", kind: Kind::Object(&SLOT_DECLARATIONS), optional: true },
    ],
};

/// What `plugin.json` holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct Manifest {
    #[serde(rename = "$schema")]
    pub schema: Option<String>,
    /// The name of the plugin's folder.
    pub id: String,
    /// What the app calls the plugin.
    pub name: String,
    pub version: String,
    /// The version of the contract that the plugin is made for.
    pub contract: String,
    #[serde(default)]
    pub contributes: Contributes,
}

pub static MANIFEST: Declaration = Declaration {
    fields: &[
        DeclaredField { name: "$schema", kind: Kind::Text, optional: true },
        DeclaredField { name: "id", kind: Kind::Id, optional: false },
        DeclaredField { name: "name", kind: Kind::Text, optional: false },
        DeclaredField { name: "version", kind: Kind::Text, optional: false },
        DeclaredField { name: "contract", kind: Kind::Text, optional: false },
        DeclaredField { name: "contributes", kind: Kind::Object(&CONTRIBUTES), optional: true },
    ],
};
