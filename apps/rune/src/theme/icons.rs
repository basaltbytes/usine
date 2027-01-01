//! Minimalist 16px stroke icons and the 7-tile Usine mark.

use rune::Icon;

/// Static 7-tile Usine mark on a 64x64 grid.
pub static USINE_MARK: Icon = Icon {
    name: "usine-mark",
    view: 64.0,
    body: concat!(
        r##"<rect x="4" y="4" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.30"/>"##,
        r##"<rect x="4" y="24" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.40"/>"##,
        r##"<rect x="4" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.50"/>"##,
        r##"<rect x="24" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.62"/>"##,
        r##"<rect x="44" y="44" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.74"/>"##,
        r##"<rect x="44" y="24" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="0.87"/>"##,
        r##"<rect x="44" y="4" width="16" height="16" rx="4" fill="#cdd6f4" fill-opacity="1.0"/>"##,
        r##"<circle cx="32" cy="32" r="6" fill="#cba6f7"/>"##,
    ),
};

pub static OVERVIEW: Icon = Icon {
    name: "usine-overview",
    view: 16.0,
    body: r#"<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/><rect x="9" y="9" width="4.75" height="4.75" rx="1" stroke="currentColor" stroke-width="1.25" fill="none"/>"#,
};

/// Overlapping double speech-bubble silhouette matching Phosphor `ChatsCircleIcon`.
pub static CONVERSATIONS: Icon = Icon {
    name: "usine-conversations",
    view: 16.0,
    body: r#"<path d="M2.39 8.6A4.4 4.4 0 1 1 4 10.21L1.75 10.85Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/><path d="M10.47 5.33A4.2 4.2 0 0 1 13.64 11.6L14.25 13.75L12.1 13.14A4.2 4.2 0 0 1 6 10.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static BOARD: Icon = Icon {
    name: "usine-board",
    view: 16.0,
    body: r#"<rect x="2.25" y="2.5" width="3.2" height="11" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="6.4" y="2.5" width="3.2" height="7.5" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="10.55" y="2.5" width="3.2" height="9.2" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
};

pub static TASKS: Icon = Icon {
    name: "usine-tasks",
    view: 16.0,
    body: r#"<path d="M2.5 4.5L3.8 5.8L6 3.5M8 4.75H13.5M2.5 8.5L3.8 9.8L6 7.5M8 8.75H13.5M2.5 12.5H5.5M8 12.5H13.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static LOOPS: Icon = Icon {
    name: "usine-loops",
    view: 16.0,
    body: r#"<path d="M12.5 5.5A4.75 4.75 0 0 0 4.4 4.2M3.5 10.5A4.75 4.75 0 0 0 11.6 11.8" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/><path d="M10.2 5.5H12.75V3M5.8 10.5H3.25V13" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static FOLDER: Icon = Icon {
    name: "usine-folder",
    view: 16.0,
    body: r#"<path d="M2.25 4.25A1.25 1.25 0 0 1 3.5 3H6.2L7.5 4.5H12.5A1.25 1.25 0 0 1 13.75 5.75V11.75A1.25 1.25 0 0 1 12.5 13H3.5A1.25 1.25 0 0 1 2.25 11.75V4.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

pub static REFRESH: Icon = Icon {
    name: "usine-refresh",
    view: 16.0,
    body: r#"<path d="M13 8A5 5 0 1 1 11.4 4.35L13 5.75V2.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static EXTERNAL: Icon = Icon {
    name: "usine-external",
    view: 16.0,
    body: r#"<path d="M9.5 3H13V6.5M13 3L7.5 8.5M11.5 9V12A1 1 0 0 1 10.5 13H4A1 1 0 0 1 3 12V5.5A1 1 0 0 1 4 4.5H7" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static FUNNEL: Icon = Icon {
    name: "usine-funnel",
    view: 16.0,
    body: r#"<path d="M2.75 3.25H13.25L9.5 8V11.75L6.5 13.25V8L2.75 3.25Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/>"#,
};

pub static SEARCH: Icon = Icon {
    name: "usine-search",
    view: 16.0,
    body: r#"<circle cx="7.2" cy="7.2" r="4.2" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M10.4 10.4L13.5 13.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
};

pub static ISSUE: Icon = Icon {
    name: "usine-issue",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" fill="none"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/>"#,
};

pub static PULL_REQUEST: Icon = Icon {
    name: "usine-pull-request",
    view: 16.0,
    body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M11.5 10.5V6.5A2 2 0 0 0 9.5 4.5H7.75M9 3L7.5 4.5L9 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static PLAY: Icon = Icon {
    name: "usine-play",
    view: 16.0,
    body: r#"<path d="M5 3.5L12.5 8L5 12.5V3.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/>"#,
};

pub static PAUSE: Icon = Icon {
    name: "usine-pause",
    view: 16.0,
    body: r#"<rect x="4" y="3.5" width="2.75" height="9" rx="0.7" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="9.25" y="3.5" width="2.75" height="9" rx="0.7" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
};

pub static CHECK: Icon = Icon {
    name: "usine-check",
    view: 16.0,
    body: r#"<path d="M3.25 8.5L6.5 11.75L12.75 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CLOSE: Icon = Icon {
    name: "usine-close",
    view: 16.0,
    body: r#"<path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>"#,
};

pub static ALERT: Icon = Icon {
    name: "usine-alert",
    view: 16.0,
    body: r#"<path d="M8 2.5L13.75 12.75H2.25L8 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M8 6.25V9.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><circle cx="8" cy="11.2" r="0.7" fill="currentColor"/>"#,
};

pub static SEND: Icon = Icon {
    name: "usine-send",
    view: 16.0,
    body: r#"<path d="M2.5 7.75L13.5 2.75L10.25 13.5L7.6 8.9L2.5 7.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

pub static SHIELD: Icon = Icon {
    name: "usine-shield",
    view: 16.0,
    body: r#"<path d="M8 2.25L13 4.25V7.75C13 10.75 10.8 12.95 8 13.75C5.2 12.95 3 10.75 3 7.75V4.25L8 2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

pub static ARROW_LEFT: Icon = Icon {
    name: "usine-arrow-left",
    view: 16.0,
    body: r#"<path d="M12.75 8H3.5M7.25 4.25L3.5 8L7.25 11.75" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static TERMINAL: Icon = Icon {
    name: "usine-terminal",
    view: 16.0,
    body: r#"<rect x="2" y="3" width="12" height="10" rx="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.75 6.25L7 8L4.75 9.75M8.25 9.75H11" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static SPARKLES: Icon = Icon {
    name: "usine-sparkles",
    view: 16.0,
    body: r#"<path d="M8 2.25L9.35 6.15L13.25 7.5L9.35 8.85L8 12.75L6.65 8.85L2.75 7.5L6.65 6.15L8 2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

pub static CHEVRON_RIGHT: Icon = Icon {
    name: "usine-chevron-right",
    view: 16.0,
    body: r#"<path d="M6 4.25L10 8L6 11.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CHEVRON_DOWN: Icon = Icon {
    name: "usine-chevron-down",
    view: 16.0,
    body: r#"<path d="M4.25 6L8 10L11.75 6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CHEVRON_UP_DOWN: Icon = Icon {
    name: "usine-chevron-up-down",
    view: 16.0,
    body: r#"<path d="M5 6.5L8 3.5L11 6.5M5 9.5L8 12.5L11 9.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static PLUS: Icon = Icon {
    name: "usine-plus",
    view: 16.0,
    body: r#"<path d="M8 3.25V12.75M3.25 8H12.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static MINUS: Icon = Icon {
    name: "usine-minus",
    view: 16.0,
    body: r#"<path d="M3.25 8H12.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static FIT: Icon = Icon {
    name: "usine-fit",
    view: 16.0,
    body: r#"<path d="M2.5 5.75V2.5H5.75M10.25 2.5H13.5V5.75M13.5 10.25V13.5H10.25M5.75 13.5H2.5V10.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static EXPAND: Icon = Icon {
    name: "usine-expand",
    view: 16.0,
    body: r#"<path d="M9.5 2.75H13.25V6.5M13.25 2.75L9 7M6.5 13.25H2.75V9.5M2.75 13.25L7 9" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static QUESTION: Icon = Icon {
    name: "usine-question",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M6.4 6.25A1.65 1.65 0 1 1 8.85 7.7C8.2 8.05 8 8.35 8 9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="8" cy="11.1" r="0.7" fill="currentColor"/>"#,
};

pub static BLOCKED: Icon = Icon {
    name: "usine-blocked",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.2 4.2L11.8 11.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

pub static TAG: Icon = Icon {
    name: "usine-tag",
    view: 16.0,
    body: r#"<path d="M2.75 8.15V3.5A0.75 0.75 0 0 1 3.5 2.75H8.15L13.1 7.7A1 1 0 0 1 13.1 9.1L9.1 13.1A1 1 0 0 1 7.7 13.1L2.75 8.15Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><circle cx="5.75" cy="5.75" r="0.85" fill="currentColor"/>"#,
};

pub static CLOCK: Icon = Icon {
    name: "usine-clock",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 5V8.25L10.25 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static TRASH: Icon = Icon {
    name: "usine-trash",
    view: 16.0,
    body: r#"<path d="M3 4.5H13M6 4.5V3.25A0.75 0.75 0 0 1 6.75 2.5H9.25A0.75 0.75 0 0 1 10 3.25V4.5M4.5 4.5L5.1 12.6A1 1 0 0 0 6.1 13.5H9.9A1 1 0 0 0 10.9 12.6L11.5 4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static ARCHIVE: Icon = Icon {
    name: "usine-archive",
    view: 16.0,
    body: r#"<rect x="2.25" y="3" width="11.5" height="3" rx="0.75" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M3.25 6V12A1 1 0 0 0 4.25 13H11.75A1 1 0 0 0 12.75 12V6M6.5 8.75H9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// The archive box with an arrow that leaves it.
pub static UNARCHIVE: Icon = Icon {
    name: "usine-unarchive",
    view: 16.0,
    body: r#"<rect x="2.25" y="3" width="11.5" height="3" rx="0.75" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M3.25 6V12A1 1 0 0 0 4.25 13H11.75A1 1 0 0 0 12.75 12V6M8 11.25V8.25M6.6 9.6L8 8.25L9.4 9.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static EYE: Icon = Icon {
    name: "usine-eye",
    view: 16.0,
    body: r#"<path d="M2 8C3.5 5 5.6 3.75 8 3.75C10.4 3.75 12.5 5 14 8C12.5 11 10.4 12.25 8 12.25C5.6 12.25 3.5 11 2 8Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
};

pub static EDIT: Icon = Icon {
    name: "usine-edit",
    view: 16.0,
    body: r#"<path d="M10.75 2.75L13.25 5.25L6 12.5H3.5V10L10.75 2.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

pub static CODE: Icon = Icon {
    name: "usine-code",
    view: 16.0,
    body: r#"<path d="M5.5 4.75L2.5 8L5.5 11.25M10.5 4.75L13.5 8L10.5 11.25M9 3.5L7 12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static GREEN_CHECK: Icon = Icon {
    name: "usine-green-check",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 8.1L7.25 9.85L10.75 6.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Branching split-arrows pointing right for outcomes.
pub static OUTCOME_SPLIT: Icon = Icon {
    name: "usine-outcome-split",
    view: 16.0,
    body: r#"<path d="M2 8H5.5L8.5 4.75H13.25M5.5 8L8.5 11.25H13.25M11.25 2.75L13.25 4.75L11.25 6.75M11.25 9.25L13.25 11.25L11.25 13.25" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Magnifying glass with plus for canvas zoom-in.
pub static ZOOM_IN: Icon = Icon {
    name: "usine-zoom-in",
    view: 16.0,
    body: r#"<circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M10.4 10.4L13.5 13.5M7 5.25V8.75M5.25 7H8.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Magnifying glass with minus for canvas zoom-out.
pub static ZOOM_OUT: Icon = Icon {
    name: "usine-zoom-out",
    view: 16.0,
    body: r#"<circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M10.4 10.4L13.5 13.5M5.25 7H8.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Four inward-pointing corner arrows for fit-to-view.
pub static FIT_IN: Icon = Icon {
    name: "usine-fit-in",
    view: 16.0,
    body: r#"<path d="M2.5 2.5L6.25 6.25M6.25 3.5V6.25H3.5M13.5 2.5L9.75 6.25M9.75 3.5V6.25H12.5M2.5 13.5L6.25 9.75M6.25 12.5V9.75H3.5M13.5 13.5L9.75 9.75M9.75 12.5V9.75H12.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Notification bell for the topbar Attention tray.
pub static BELL: Icon = Icon {
    name: "usine-bell",
    view: 16.0,
    body: r#"<path d="M4.25 6.75A3.75 3.75 0 0 1 11.75 6.75C11.75 9.75 13 11 13.5 11.5H2.5C3 11 4.25 9.75 4.25 6.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M6.4 12.75A1.65 1.65 0 0 0 9.6 12.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

pub static GRIP: Icon = Icon {
    name: "usine-grip",
    view: 16.0,
    body: r#"<circle cx="6" cy="4" r="1.25" fill="currentColor"/><circle cx="10" cy="4" r="1.25" fill="currentColor"/><circle cx="6" cy="8" r="1.25" fill="currentColor"/><circle cx="10" cy="8" r="1.25" fill="currentColor"/><circle cx="6" cy="12" r="1.25" fill="currentColor"/><circle cx="10" cy="12" r="1.25" fill="currentColor"/>"#,
};

/// Three horizontal dots for contextual overflow menus.
pub static DOTS_THREE: Icon = Icon {
    name: "usine-dots-three",
    view: 16.0,
    body: r#"<circle cx="3.75" cy="8" r="1.15" fill="currentColor"/><circle cx="8" cy="8" r="1.15" fill="currentColor"/><circle cx="12.25" cy="8" r="1.15" fill="currentColor"/>"#,
};

/// Horizontal inward fold arrows for folding board lanes.
pub static FOLD_LANE: Icon = Icon {
    name: "usine-fold-lane",
    view: 16.0,
    body: r#"<path d="M8 2.5V13.5M2 8H6M4.25 6L6.25 8L4.25 10M14 8H10M11.75 6L9.75 8L11.75 10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Closed GitHub issue icon (circle with check mark).
pub static ISSUE_CLOSED: Icon = Icon {
    name: "usine-issue-closed",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M5.75 8.1L7.35 9.7L10.5 6.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Merged GitHub pull request icon.
pub static PR_MERGED: Icon = Icon {
    name: "usine-pr-merged",
    view: 16.0,
    body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="11.5" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M4.5 5.5C4.5 8.2 7.2 10.5 10 11.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Closed (unmerged) GitHub pull request icon.
pub static PR_CLOSED: Icon = Icon {
    name: "usine-pr-closed",
    view: 16.0,
    body: r#"<circle cx="4.5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.5V10.5M11.5 10.5V7.5M10 3L13 6M13 3L10 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Diagonal top-right arrow.
pub static ARROW_UP_RIGHT: Icon = Icon {
    name: "usine-arrow-up-right",
    view: 16.0,
    body: r#"<path d="M4.5 11.5L11.5 4.5M6 4.5H11.5V10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Upward chevron for error navigation and disclosures.
pub static CHEVRON_UP: Icon = Icon {
    name: "usine-chevron-up",
    view: 16.0,
    body: r#"<path d="M4.25 10L8 6L11.75 10" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// File diff icon for changed files and unified diffs.
pub static FILE_DIFF: Icon = Icon {
    name: "usine-file-diff",
    view: 16.0,
    body: r#"<path d="M3.5 2.25H9.25L12.5 5.5V13.25A0.75 0.75 0 0 1 11.75 14H4.25A0.75 0.75 0 0 1 3.5 13.25V2.25Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M9 2.25V5.75H12.5M6.25 8.5H9.75M8 6.75V10.25M6.25 12H9.75" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Copy-to-clipboard icon.
pub static COPY: Icon = Icon {
    name: "usine-copy",
    view: 16.0,
    body: r#"<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.25" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3.5 10.5H3.25A1 1 0 0 1 2.25 9.5V3.25A1 1 0 0 1 3.25 2.25H9.5A1 1 0 0 1 10.5 3.25V3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Git commit glyph for attempt commit ranges and merge commits.
pub static GIT_COMMIT: Icon = Icon {
    name: "usine-git-commit",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="2.4" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M2 8H5.6M10.4 8H14" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/>"#,
};

/// Git branch glyph.
pub static GIT_BRANCH: Icon = Icon {
    name: "usine-git-branch",
    view: 16.0,
    body: r#"<circle cx="4.5" cy="3.75" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="4.5" cy="12.25" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.5" cy="6.25" r="1.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 5.25V10.75M11.5 7.75C11.5 9.75 8.5 10.75 6 10.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Stacked layers glyph for delegations and step outputs.
pub static LAYERS: Icon = Icon {
    name: "usine-layers",
    view: 16.0,
    body: r#"<path d="M8 2.5L13.5 5.5L8 8.5L2.5 5.5L8 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/><path d="M2.5 8.25L8 11.25L13.5 8.25M2.5 10.75L8 13.75L13.5 10.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Chain-link glyph for section cross-references and related jump chips.
pub static LINK: Icon = Icon {
    name: "usine-link",
    view: 16.0,
    body: r#"<path d="M6.75 9.25L9.25 6.75M8.5 11.25L7.1 12.65A2.5 2.5 0 0 1 3.55 9.1L4.95 7.7M7.5 4.75L8.9 3.35A2.5 2.5 0 0 1 12.45 6.9L11.05 8.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Info circle glyph for informational banners and omitted diff notices.
pub static INFO: Icon = Icon {
    name: "usine-info",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 7.25V11" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><circle cx="8" cy="5.2" r="0.7" fill="currentColor"/>"#,
};

/// Open book glyph for overview and documentation walkthrough sections.
pub static BOOK: Icon = Icon {
    name: "usine-book",
    view: 16.0,
    body: r#"<path d="M2.5 3.75H6.25A1.75 1.75 0 0 1 8 5.5V12.75A1.5 1.5 0 0 0 6.5 11.5H2.5V3.75ZM13.5 3.75H9.75A1.75 1.75 0 0 0 8 5.5V12.75A1.5 1.5 0 0 1 9.5 11.5H13.5V3.75Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" fill="none"/>"#,
};

/// Hollow circle glyph for unreviewed walkthrough outline items.
pub static CIRCLE: Icon = Icon {
    name: "usine-circle",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.25" stroke="currentColor" stroke-width="1.25" fill="none"/>"#,
};

/// Upward arrow glyph for the circular composer Send button.
pub static ARROW_UP: Icon = Icon {
    name: "usine-arrow-up",
    view: 16.0,
    body: r#"<path d="M8 12.75V3.5M4.25 7.25L8 3.5L11.75 7.25" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Downward arrow glyph for the floating Jump-to-latest button.
pub static ARROW_DOWN: Icon = Icon {
    name: "usine-arrow-down",
    view: 16.0,
    body: r#"<path d="M8 3.25V12.5M4.25 8.75L8 12.5L11.75 8.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Return key glyph for keyboard shortcut hints.
pub static KEY_RETURN: Icon = Icon {
    name: "usine-key-return",
    view: 16.0,
    body: r#"<path d="M14 2.75V7.75A2 2 0 0 1 12 9.75H2.5M6.25 6L2.5 9.75L6.25 13.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Up arrow key glyph for keyboard shortcut hints.
pub static KEY_UP: Icon = Icon {
    name: "usine-key-up",
    view: 16.0,
    body: r#"<path d="M8 13.75V2.25M3.5 6.75L8 2.25L12.5 6.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Down arrow key glyph for keyboard shortcut hints.
pub static KEY_DOWN: Icon = Icon {
    name: "usine-key-down",
    view: 16.0,
    body: r#"<path d="M8 2.25V13.75M3.5 9.25L8 13.75L12.5 9.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Solid square stop glyph for cancelling a running supervisor turn.
pub static STOP_SQUARE: Icon = Icon {
    name: "usine-stop-square",
    view: 16.0,
    body: r#"<rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.25" fill="currentColor"/>"#,
};

/// User silhouette glyph for thread author metadata.
pub static USER: Icon = Icon {
    name: "usine-user",
    view: 16.0,
    body: r#"<circle cx="8" cy="5.5" r="2.5" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3.25 13.25C3.75 10.6 5.6 9.25 8 9.25C10.4 9.25 12.25 10.6 12.75 13.25" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Gear glyph for project and instance Settings navigation.
pub static GEAR: Icon = Icon {
    name: "usine-gear",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="2.1" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 2.25V3.5M8 12.5V13.75M2.25 8H3.5M12.5 8H13.75M3.9 3.9L4.8 4.8M11.2 11.2L12.1 12.1M12.1 3.9L11.2 4.8M4.8 11.2L3.9 12.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" fill="none"/><circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.1" fill="none"/>"#,
};

/// Robot head glyph for Instance Agents navigation.
pub static ROBOT: Icon = Icon {
    name: "usine-robot",
    view: 16.0,
    body: r#"<rect x="2.75" y="4.75" width="10.5" height="8" rx="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8 2.25V4.75M1.5 8.75H2.75M13.25 8.75H14.5M6 10.5H10" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="6" cy="8" r="0.85" fill="currentColor"/><circle cx="10" cy="8" r="0.85" fill="currentColor"/>"#,
};

/// Stacked server glyph for Instance Workers navigation.
pub static SERVER: Icon = Icon {
    name: "usine-server",
    view: 16.0,
    body: r#"<rect x="2.25" y="2.75" width="11.5" height="4.25" rx="1.1" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="2.25" y="9" width="11.5" height="4.25" rx="1.1" stroke="currentColor" stroke-width="1.2" fill="none"/><circle cx="11.25" cy="4.85" r="0.75" fill="currentColor"/><circle cx="11.25" cy="11.15" r="0.75" fill="currentColor"/>"#,
};

/// Multi-user glyph for Instance Members navigation.
pub static USERS: Icon = Icon {
    name: "usine-users",
    view: 16.0,
    body: r#"<circle cx="6.25" cy="5.75" r="2.25" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M2.25 13C2.75 10.7 4.35 9.5 6.25 9.5C8.15 9.5 9.75 10.7 10.25 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><path d="M10.25 4A1.9 1.9 0 0 1 11.75 7.45M11 9.75C12.35 10 13.35 11.05 13.75 13" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/>"#,
};

/// Key glyph for Instance Tokens navigation.
pub static KEY: Icon = Icon {
    name: "usine-key",
    view: 16.0,
    body: r#"<circle cx="5.5" cy="8" r="2.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M8.25 8H13.75M11.5 8V10.25M13.5 8V9.75" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Sign-out doorway arrow glyph for session sign-out.
pub static SIGN_OUT: Icon = Icon {
    name: "usine-sign-out",
    view: 16.0,
    body: r#"<path d="M6.5 2.75H3.75A1 1 0 0 0 2.75 3.75V12.25A1 1 0 0 0 3.75 13.25H6.5M10.5 5.25L13.25 8L10.5 10.75M6.25 8H13" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Counter-clockwise clock glyph for configuration history.
pub static HISTORY: Icon = Icon {
    name: "usine-history",
    view: 16.0,
    body: r#"<path d="M3.1 6.5A5.25 5.25 0 1 1 3.75 11.2M2.5 3.5V6.75H5.75M8 5.25V8.25L10.25 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Window with a pane on its right edge, for showing and hiding the inspector.
pub static INSPECTOR: Icon = Icon {
    name: "usine-inspector",
    view: 16.0,
    body: r#"<rect x="2" y="3" width="12" height="10" rx="1.75" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M10 3V13" stroke="currentColor" stroke-width="1.2" fill="none"/>"#,
};

/// Bar chart glyph for Overview and Agent statistics.
pub static CHART: Icon = Icon {
    name: "usine-chart",
    view: 16.0,
    body: r#"<path d="M2.25 13.25H13.75" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><rect x="3.5" y="8.25" width="2.25" height="5" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/><rect x="6.85" y="5.5" width="2.25" height="7.75" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/><rect x="10.25" y="3" width="2.25" height="10.25" rx="0.5" stroke="currentColor" stroke-width="1.15" fill="none"/>"#,
};

/// Square with diagonal outward arrow for deep links.
pub static EXTERNAL_SQUARE: Icon = Icon {
    name: "usine-external-square",
    view: 16.0,
    body: r#"<path d="M9.5 2.75H13.25V6.5M13.25 2.75L7.75 8.25M11.75 9V12.25A1 1 0 0 1 10.75 13.25H3.75A1 1 0 0 1 2.75 12.25V5.25A1 1 0 0 1 3.75 4.25H7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Electrical plug glyph for Instance Plugins navigation.
pub static PLUG: Icon = Icon {
    name: "usine-plug",
    view: 16.0,
    body: r#"<path d="M5.75 2.5V5.75M10.25 2.5V5.75M4 5.75H12V8.25A4 4 0 0 1 8 12.25A4 4 0 0 1 4 8.25V5.75ZM8 12.25V14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Push pin of a pinned tab, matching the filled Phosphor `PushPinIcon`.
pub static PIN: Icon = Icon {
    name: "usine-pin",
    view: 16.0,
    body: r#"<path d="M14.708 6.5l-3.342 3.353c0.285 0.792 0.403 2.118 -0.824 3.75A0.996 0.996 0 0 1 9.812 14c-0.024 0 -0.047 0 -0.071 0a1 1 0 0 1 -0.708 -0.293L6.018 10.688 3.354 13.354a0.5 0.5 0 0 1 -0.708 -0.708L5.312 9.982l-3.019 -3.019A1 1 0 0 1 2.375 5.477c1.589 -1.282 3.109 -1.03 3.775 -0.821L9.5 1.294a1 1 0 0 1 1.414 0l3.793 3.792A1 1 0 0 1 14.708 6.5Z" fill="currentColor"/>"#,
};

/// The GitHub mark, from Octicons (`mark-github-16`), as large as [`ISSUE`].
pub static GITHUB: Icon = Icon {
    name: "usine-github",
    view: 16.0,
    body: r#"<path transform="translate(1.5 1.5) scale(0.8125)" d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" fill="currentColor"/>"#,
};

/// The Sentry mark, from Simple Icons (`sentry`), as large as [`ISSUE`].
pub static SENTRY: Icon = Icon {
    name: "usine-sentry",
    view: 24.0,
    body: r#"<path transform="translate(1.5 1.25) scale(0.875)" d="M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z" fill="currentColor"/>"#,
};
