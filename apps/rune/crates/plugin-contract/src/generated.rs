//! Generated from `contract.json`, `manifest.json`, and `ui.json`. Run `cargo run -p usine-rune-plugin-contract -- --write`.

use serde::Deserialize;

use crate::{Declaration, DeclaredField, Field, Kind, Module, Shape, SlotUse};

/// The version of the contract.
pub const VERSION: &str = "0.7";

pub const MODULES: &[Module] = &[
    Module { name: "@usine/desktop", functions: &["definePlugin", "commands.run", "data.overview", "data.projects", "data.onChange", "http.fetch", "toast", "app.route", "app.onRoute", "app.connection", "format.relativeTime", "format.duration", "format.number"] },
    Module { name: "@usine/desktop/ui", functions: &["row", "col", "box", "spacer", "text", "rich", "each", "virtualList", "icon", "pill", "status", "heading", "callout", "empty", "button", "iconButton", "link", "table", "markdown", "code", "diff"] },
    Module { name: "@usine/desktop/init", functions: &["addCommand", "addEntry", "addPage", "bindKey"] },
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
        name: "FetchOptions",
        fields: &[
            Field { name: "method", optional: true },
            Field { name: "headers", optional: true },
            Field { name: "body", optional: true },
        ],
    },
    Shape {
        name: "FetchResponse",
        fields: &[
            Field { name: "status", optional: false },
            Field { name: "ok", optional: false },
            Field { name: "headers", optional: false },
            Field { name: "text", optional: false },
            Field { name: "json", optional: false },
        ],
    },
    Shape {
        name: "HttpError",
        fields: &[
            Field { name: "code", optional: false },
            Field { name: "message", optional: false },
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
        name: "Rows",
        fields: &[
            Field { name: "title", optional: true },
            Field { name: "items", optional: false },
        ],
    },
    Shape {
        name: "RowsItem",
        fields: &[
            Field { name: "label", optional: false },
            Field { name: "icon", optional: true },
            Field { name: "detail", optional: true },
            Field { name: "count", optional: true },
            Field { name: "command", optional: true },
            Field { name: "target", optional: true },
        ],
    },
    Shape {
        name: "ShownAgent",
        fields: &[
            Field { name: "agent", optional: false },
        ],
    },
    Shape {
        name: "ShownWorker",
        fields: &[
            Field { name: "worker", optional: false },
        ],
    },
    Shape {
        name: "Plugin",
        fields: &[
            Field { name: "commands", optional: true },
            Field { name: "slots", optional: true },
            Field { name: "pages", optional: true },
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
    Shape {
        name: "InitSection",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "position", optional: true },
            Field { name: "show", optional: false },
        ],
    },
    Shape {
        name: "InitCard",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "position", optional: true },
            Field { name: "draw", optional: false },
        ],
    },
    Shape {
        name: "InitAgentSection",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "position", optional: true },
            Field { name: "draw", optional: false },
        ],
    },
    Shape {
        name: "InitWorkerSection",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "position", optional: true },
            Field { name: "draw", optional: false },
        ],
    },
    Shape {
        name: "InitPage",
        fields: &[
            Field { name: "id", optional: false },
            Field { name: "title", optional: false },
            Field { name: "icon", optional: false },
            Field { name: "draw", optional: false },
        ],
    },
    Shape {
        name: "InitEntries",
        fields: &[
            Field { name: "sidebar", optional: false },
            Field { name: "status_bar", optional: false },
            Field { name: "inspector.agent", optional: false },
            Field { name: "inspector.worker", optional: false },
            Field { name: "overview", optional: false },
        ],
    },
    Shape {
        name: "BoxProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
            Field { name: "pad", optional: true },
            Field { name: "px", optional: true },
            Field { name: "py", optional: true },
            Field { name: "pt", optional: true },
            Field { name: "pr", optional: true },
            Field { name: "pb", optional: true },
            Field { name: "pl", optional: true },
            Field { name: "gap", optional: true },
            Field { name: "align", optional: true },
            Field { name: "justify", optional: true },
            Field { name: "center", optional: true },
            Field { name: "wrap", optional: true },
            Field { name: "cols", optional: true },
            Field { name: "fill", optional: true },
            Field { name: "hover", optional: true },
            Field { name: "press", optional: true },
            Field { name: "border", optional: true },
            Field { name: "borderWidth", optional: true },
            Field { name: "radius", optional: true },
            Field { name: "clip", optional: true },
            Field { name: "opacity", optional: true },
            Field { name: "hoverGroup", optional: true },
            Field { name: "revealOnHover", optional: true },
            Field { name: "scrollX", optional: true },
            Field { name: "scrollY", optional: true },
            Field { name: "onPress", optional: true },
            Field { name: "disabled", optional: true },
            Field { name: "cursor", optional: true },
            Field { name: "role", optional: true },
            Field { name: "label", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "TextProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "style", optional: true },
            Field { name: "color", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
            Field { name: "wrap", optional: true },
            Field { name: "truncate", optional: true },
            Field { name: "maxLines", optional: true },
            Field { name: "textAlign", optional: true },
            Field { name: "selectable", optional: true },
            Field { name: "opacity", optional: true },
            Field { name: "hoverGroupColor", optional: true },
            Field { name: "revealOnHover", optional: true },
            Field { name: "role", optional: true },
            Field { name: "label", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "RichPart",
        fields: &[
            Field { name: "text", optional: false },
            Field { name: "color", optional: true },
            Field { name: "bold", optional: true },
            Field { name: "italic", optional: true },
            Field { name: "underline", optional: true },
            Field { name: "strike", optional: true },
            Field { name: "mono", optional: true },
        ],
    },
    Shape {
        name: "ListProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "count", optional: false },
            Field { name: "estimatedRowHeight", optional: true },
            Field { name: "renderRow", optional: false },
            Field { name: "rowKey", optional: true },
            Field { name: "version", optional: true },
            Field { name: "rowVersions", optional: true },
            Field { name: "scrollToIndex", optional: true },
            Field { name: "gap", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
            Field { name: "role", optional: true },
            Field { name: "label", optional: true },
        ],
    },
    Shape {
        name: "IconProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "size", optional: true },
            Field { name: "color", optional: true },
            Field { name: "label", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "PillProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "tone", optional: true },
            Field { name: "icon", optional: true },
            Field { name: "compact", optional: true },
            Field { name: "code", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "StatusProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "label", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "HeadingProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "count", optional: true },
        ],
    },
    Shape {
        name: "CalloutProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "title", optional: true },
            Field { name: "tone", optional: true },
        ],
    },
    Shape {
        name: "EmptyProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
        ],
    },
    Shape {
        name: "ButtonProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "onPress", optional: false },
            Field { name: "icon", optional: true },
            Field { name: "variant", optional: true },
            Field { name: "size", optional: true },
            Field { name: "disabled", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "IconButtonProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "label", optional: false },
            Field { name: "onPress", optional: false },
            Field { name: "variant", optional: true },
            Field { name: "size", optional: true },
            Field { name: "disabled", optional: true },
        ],
    },
    Shape {
        name: "LinkProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "href", optional: true },
            Field { name: "onPress", optional: true },
            Field { name: "icon", optional: true },
            Field { name: "help", optional: true },
        ],
    },
    Shape {
        name: "TableProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "columns", optional: false },
            Field { name: "rows", optional: false },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
        ],
    },
    Shape {
        name: "TableColumn",
        fields: &[
            Field { name: "title", optional: false },
            Field { name: "w", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "align", optional: true },
        ],
    },
    Shape {
        name: "TableRow",
        fields: &[
            Field { name: "cells", optional: false },
            Field { name: "onPress", optional: true },
        ],
    },
    Shape {
        name: "MarkdownProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
        ],
    },
    Shape {
        name: "CodeProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "language", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
        ],
    },
    Shape {
        name: "DiffProps",
        fields: &[
            Field { name: "key", optional: true },
            Field { name: "w", optional: true },
            Field { name: "h", optional: true },
            Field { name: "minW", optional: true },
            Field { name: "minH", optional: true },
            Field { name: "maxW", optional: true },
            Field { name: "maxH", optional: true },
            Field { name: "grow", optional: true },
            Field { name: "shrink", optional: true },
            Field { name: "m", optional: true },
            Field { name: "mx", optional: true },
            Field { name: "my", optional: true },
            Field { name: "mt", optional: true },
            Field { name: "mr", optional: true },
            Field { name: "mb", optional: true },
            Field { name: "ml", optional: true },
        ],
    },
];

pub const TONES: &[&str] = &["neutral", "good", "waiting", "attention", "bad"];

pub const ICONS: &[&str] = &["alert", "archive", "bell", "board", "book", "chart", "check", "circle", "clock", "code", "conversations", "external", "eye", "folder", "gear", "git-branch", "git-commit", "history", "info", "issue", "key", "layers", "link", "loops", "overview", "pause", "play", "plug", "pull-request", "refresh", "robot", "search", "server", "shield", "sparkles", "tag", "tasks", "terminal", "user", "users"];

pub const COLORS: &[&str] = &["sunken", "panel", "canvas", "surface", "surface-hover", "surface-active", "text", "text-secondary", "text-muted", "text-faint", "ink-on-accent", "accent", "info", "run-active", "run-waiting", "needs-you", "run-failed", "run-succeeded", "run-canceled", "warning", "border-subtle", "border-input", "border-strong", "border-overlay", "hover-subtle", "hover-strong", "overlay-scrim", "shadow", "note-fill", "brand-tile-bg", "chart-series-1", "chart-series-2", "chart-series-3", "chart-series-4", "chart-series-5", "chart-series-6"];

pub const TEXT_STYLES: &[&str] = &["heading-xl", "heading-lg", "document", "body", "body-medium", "body-sm", "ui", "ui-medium", "small", "small-medium", "mono-md", "mono-sm", "mono-table", "tabular-sm", "tabular-ui"];

pub const ROLES: &[&str] = &["alert", "article", "blockquote", "button", "cell", "code", "columnheader", "figure", "grid", "gridcell", "group", "heading", "image", "link", "list", "listitem", "note", "paragraph", "region", "row", "rowheader", "separator", "status", "table", "text"];

pub const SLOTS: &[(&str, SlotUse)] = &[
    ("sidebar", SlotUse::Shape("rows")),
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
