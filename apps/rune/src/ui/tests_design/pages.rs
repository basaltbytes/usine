//! Margins, lines, cards, and left edges that pages of one kind share.

use chrono::DateTime;
use rune::render::Kind;
use rune::{ElementInfo, Tx};
use serde_json::json;
use usine_rune_core::api::types::{ConfigurationDraftView, ConfigurationEntityKey};
use usine_rune_core::commands::{BackendEvent, ConfigurationEntityProbe};

use super::{SIZES, ancestors, drawn_edges, edges, keyed, mount_scene};
use crate::state::{AppState, full_time_label};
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
/// beside the tabs of a walkthrough, a line on another side of the tabs, a mark of the open tab that
/// isn't as wide as its label, and a first label that doesn't start where the page does.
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
            let tab_of =
                |e: &ElementInfo| ancestors(&elements, e).find(|i| elements[*i].role == "tab");
            let (tab, mark) = elements
                .iter()
                .filter(|e| e.fill == theme.colors.accent)
                .find_map(|e| Some((&elements[tab_of(e)?], e)))
                .unwrap_or_else(|| panic!("{context} has no open tab"));
            let labels = || elements.iter().filter(|e| e.text.is_some());
            let label = labels().find(|e| e.path.starts_with(&tab.path));
            let [from, _, to, bottom] = edges(label.expect("a label").rect);
            let [mark_from, _, mark_to, mark_bottom] = edges(mark.rect);
            assert_eq!([mark_from, mark_to], [from, to], "{context}");
            assert!(mark_bottom > bottom, "{context}");
            let line = ancestors(&elements, tab)
                .map(|i| &elements[i])
                .find(|e| e.border_color == Some(theme.colors.border_subtle))
                .unwrap_or_else(|| panic!("{context} has no line"));
            let header = keyed(&elements, "page-header");
            let [left, _, right, bottom] = edges(line.rect);
            let [start, _, end, _] = edges(header.rect);
            assert_eq!([left, right], [start, end], "{context}");
            let first = labels().find(|e| tab_of(e).is_some()).expect("a label");
            assert_eq!(edges(first.rect)[0], start, "{context}");
            assert_eq!(bottom, edges(tab.rect)[3], "{context}");
            let drawn = drawn_edges(&rt, line);
            assert_eq!(drawn, [false, false, false, true], "{context}");
        }
    }
}

fn save_bar(elements: &[ElementInfo]) -> &ElementInfo {
    elements
        .iter()
        .find(|e| {
            let key = e.key.as_deref();
            key.is_some_and(|key| key.starts_with("entity-save-bar-"))
        })
        .expect("save bar")
}

/// Opens the form of a new role binding, after the server answers that its name is free.
fn open_new_binding(state: &mut AppState) {
    let (kind, name) = ("binding", "review-binding");
    state.entity_editor.start_create(kind, None, None);
    state.probe_entity_name(kind.to_owned(), name.to_owned());
    let template = ConfigurationDraftView {
        key: ConfigurationEntityKey::new(kind, name),
        value: json!({ "name": name, "role": "viewer" }),
        text: format!("name: {name}\nrole: viewer\n"),
        problems: Vec::new(),
    };
    let free = BackendEvent::ConfigurationEntityProbed {
        kind: kind.to_owned(),
        identifier: name.to_owned(),
        result: Ok(ConfigurationEntityProbe::Available {
            head: 1,
            template: Box::new(template),
        }),
    };
    state.apply_backend_event(free, &mut Tx::at(0.0));
}

/// Catches a supervisor form that lies on the page while the GitHub identity above it is a card,
/// and a save bar with the look of a nested card where no card holds it: on a page of its own, or
/// in a form that opens within a page.
#[test]
fn the_supervisor_form_is_a_card_like_the_github_identity() {
    let theme = UsineTheme::mocha();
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
            let save = save_bar(&elements);
            assert!(save.path.starts_with(&card.path), "{context}");
            assert_eq!(save.fill, theme.colors.canvas, "{context}");
        }
        for scene in ["instance-settings", "access"] {
            let (rt, _rx) = mount_scene(scene, size, |s| {
                if scene == "access" {
                    open_new_binding(s);
                }
            });
            let elements = rt.elements();
            let save = save_bar(&elements);
            assert_eq!(
                (save.fill, save.radius),
                (theme.colors.panel, theme.kit.radius.md),
                "{scene} {size:?}"
            );
        }
    }
}

/// Catches a header without the time of the last check or without the times of the repositories in
/// its tooltip, and a refresh icon beside it, which looks like a button and does nothing.
#[test]
fn the_time_of_the_last_check_is_only_text() {
    let checked = "2026-12-08T21:45:55Z";
    let tooltip = format!("acme/core: {}", full_time_label(checked));
    let checked = DateTime::parse_from_rfc3339(checked).expect("time");
    let now = checked.timestamp_millis() + 2 * 60 * 1000;
    for scene in ["overview", "needs-attention", "overview-stats"] {
        let (mut rt, _rx) = mount_scene(scene, SIZES[0], |s| s.deterministic_now_ms = Some(now));
        let elements = rt.elements();
        let time = with_text(&elements, "Checked 2m ago");
        let around = || ancestors(&elements, time).map(|i| &elements[i]);
        let help = std::iter::once(time)
            .chain(around())
            .find_map(|e| e.help.as_deref());
        assert_eq!(help, Some(tooltip.as_str()), "{scene}");

        let end = around()
            .find(|e| e.key.as_deref() == Some("page-actions"))
            .expect("the end of the header");
        let paint = rt.paint_subtree_at_scale(&end.path, 1.0).expect("paint");
        let left = time.rect[0] - end.rect[0];
        let right = left + time.rect[2];
        assert!(!paint.instances.is_empty(), "{scene} shows no time");
        for drawn in &paint.instances {
            let [x, _, width, _] = drawn.rect;
            let middle = x + width / 2.0;
            assert!(
                drawn.kind() == Some(Kind::Glyph) && (left..right).contains(&middle),
                "{scene} shows more than the time: {drawn:?}"
            );
        }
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
        let mut needs = overview.needs_you().to_vec();
        // An entry is either active or dismissed. The approval stays active.
        let dismissed = needs.split_off(2);
        overview.set_attention(needs, dismissed);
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
