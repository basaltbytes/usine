//! Margins, lines, cards, and left edges that pages of one kind share.

use rune::ElementInfo;

use super::{SIZES, ancestors, edges, keyed, mount_scene};
use crate::theme::UsineTheme;

fn with_text<'a>(elements: &'a [ElementInfo], text: &str) -> &'a ElementInfo {
    elements
        .iter()
        .find(|e| e.text.as_deref() == Some(text))
        .unwrap_or_else(|| panic!("missing text {text}"))
}

/// Catches a list that touches the line under the page header, or starts at another distance from
/// it than the list of the page beside it.
#[test]
fn lists_start_at_one_distance_from_the_header_line() {
    for size in SIZES {
        for (scene, first) in [
            ("board", "board-columns-row"),
            ("tasks", "tasks-table"),
            ("loops-list", "list-loop-card-core/implement"),
        ] {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let header = keyed(&elements, "page-header");
            let band = &elements[header.parent.expect("header band")];
            let line = edges(band.rect)[3];
            let top = keyed(&elements, first).rect[1];
            assert_eq!(top - line, 20.0, "{scene} {size:?}");
        }
    }
}

/// Catches a line under the tabs that stops after the last tab, or before the size of the change
/// beside the tabs of a walkthrough.
#[test]
fn the_line_under_the_tabs_spans_the_page() {
    let theme = UsineTheme::mocha();
    for size in SIZES {
        for scene in [
            "task",
            "task-files",
            "task-walkthrough",
            "task-walkthrough-picker",
            "project-settings",
            "instance-settings",
            "access",
            "history",
        ] {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let context = format!("{scene} {size:?}");
            let tab = elements
                .iter()
                .find(|e| e.role == "tab" && e.border_color == Some(theme.colors.accent))
                .unwrap_or_else(|| panic!("{context} has no open tab"));
            let line = ancestors(&elements, tab)
                .map(|i| &elements[i])
                .find(|e| e.border_color == Some(theme.colors.border_subtle))
                .unwrap_or_else(|| panic!("{context} has no line"));
            let header = keyed(&elements, "page-header");
            let [left, _, right, bottom] = edges(line.rect);
            let [start, _, end, _] = edges(header.rect);
            assert_eq!([left, right], [start, end], "{context}");
            assert_eq!(bottom, edges(tab.rect)[3], "{context}");
        }
    }
}

/// Catches a supervisor form that lies on the page while the GitHub identity above it is a card.
#[test]
fn the_supervisor_form_is_a_card_like_the_github_identity() {
    for size in SIZES {
        for scene in ["setup-supervisor-ready", "setup-supervisor-not-ready"] {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let context = format!("{scene} {size:?}");
            let github = keyed(&elements, "setup-github-card");
            let title = with_text(&elements, "Supervisor setup");
            let card = ancestors(&elements, title)
                .map(|i| &elements[i])
                .find(|e| e.border_color.is_some())
                .unwrap_or_else(|| panic!("{context} has no card"));
            assert_eq!(
                (card.fill, card.radius, card.border_color, card.inset),
                (
                    github.fill,
                    github.radius,
                    github.border_color,
                    github.inset
                ),
                "{context}"
            );
            assert_eq!(
                [card.rect[0], card.rect[2]],
                [github.rect[0], github.rect[2]],
                "{context}"
            );
            // The save bar is a card in this card, which the fill of the page sets apart.
            let theme = UsineTheme::mocha();
            let save = elements
                .iter()
                .find(|e| {
                    let key = e.key.as_deref();
                    key.is_some_and(|key| key.starts_with("entity-save-bar-"))
                })
                .expect("save bar");
            assert!(save.path.starts_with(&card.path), "{context}");
            assert_eq!(save.fill, theme.colors.canvas, "{context}");
        }
    }
}

/// Catches a refresh icon beside the time of the last check, which looks like a button and does
/// nothing.
#[test]
fn the_time_of_the_last_check_is_only_text() {
    for scene in ["overview", "needs-attention", "overview-stats"] {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let elements = rt.elements();
        let actions = elements
            .iter()
            .position(|e| e.key.as_deref() == Some("page-actions"))
            .expect("the end of the header");
        let mut inside = elements
            .iter()
            .filter(|e| ancestors(&elements, e).any(|i| i == actions));
        assert!(
            inside.all(|e| e.text.is_some() && !e.focusable),
            "{scene} shows more than the time"
        );
        let checked = keyed(&elements, "overview-last-checked");
        assert!(checked.help.is_some(), "{scene}");
    }
}

/// Catches an empty section of Overview that looks unlike the empty section below it.
#[test]
fn empty_sections_of_overview_look_alike() {
    for (scene, messages) in [
        (
            "setup-banner",
            &["Nothing running", "Not checked yet", "No recent runs"][..],
        ),
        ("overview-approvals", &["Nothing stalled"]),
    ] {
        let (rt, _rx) = mount_scene(scene, SIZES[0], |_| {});
        let elements = rt.elements();
        let small = UsineTheme::mocha().kit.ty.small;
        let left = keyed(&elements, "page-title").rect[0];
        for message in messages {
            let text = with_text(&elements, message);
            let style = text.text_style.as_ref().expect("message style");
            assert_eq!(style.size, small.size, "{scene} {message}");
            // The icon is 14 points wide, with 8 points beside it.
            assert_eq!(text.rect[0], left + 22.0, "{scene} {message}");
        }
    }
}

/// Catches a part of the notification tray that starts left or right of the parts above it, and an
/// inset that leaves no room for the buttons of an entry on one line.
#[test]
fn the_parts_of_the_tray_share_one_left_edge() {
    let (rt, _rx) = mount_scene("notification-tray", SIZES[0], |s| {
        let overview = s.overview.as_mut().expect("overview");
        let needs = overview.needs_you().to_vec();
        overview.set_attention(needs.clone(), needs[..1].to_vec());
        s.tray_dismissed_expanded = true;
    });
    let elements = rt.elements();
    let tray = keyed(&elements, "notification-tray-panel");
    let in_tray = |text: &str| {
        let found = elements
            .iter()
            .find(|e| e.path.starts_with(&tray.path) && e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("missing {text}")).rect
    };
    for text in [
        "Needs attention",
        "Approval needed",
        "core/implement: approval needed",
        "Hide dismissed (1)",
        "View all on Overview",
    ] {
        assert_eq!(in_tray(text)[0], tray.rect[0] + 16.0, "{text}");
    }
    assert_eq!(in_tray("Approve")[1], in_tray("Dismiss")[1]);
    let dismissed = elements
        .iter()
        .find(|e| {
            let key = e.key.as_deref();
            key.is_some_and(|key| key.starts_with("tray-need-card-d-"))
        })
        .expect("dismissed entry");
    let [left, _, right, _] = edges(dismissed.rect);
    let [start, _, end, _] = edges(tray.rect);
    assert_eq!([left - start, end - right], [16.0; 2]);
}
