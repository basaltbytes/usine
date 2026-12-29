//! The scene with every control of `ui/components/` and the kit controls that the app uses.

use rune::{Align, Chord, ChordKey, ChordMod, El, TextEdit, col, row, text};
use rune_kit::shell::TabItem;
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, NumberField,
    NumberFieldState, Select, SelectAppearance, State, TextArea, TextInput,
};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Callout, Checkbox, Column, OptionList, Pill, ProgressBar, ProgressRing, SegmentedControl,
    Switch, SwitchRow, compact_empty_state, count_pill, data_table, described_label_chip,
    dialog_footer, external_pill, fact_row, field_block, field_divider, field_row, filter_field,
    floating_pill, gate_target_row, item_mark_el, jump_pill, key_legend, keycaps,
    loading_skeleton_row, mono_chip, nested_standard_card, page_tab, page_tabs, panel_card,
    section_heading, slot_bars, state_dot, status_badge, tone_pill, two_step_danger_button,
    usine_mark_running_el, worker_pill,
};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::shell::tabs::styled as window_tabs;

const COLUMN: f32 = 426.0;
/// The width inside a card: a column without the padding and the border of the card.
const INSIDE: f32 = COLUMN - 22.0;
const NAME: f32 = 74.0;
const URL: &str = "https://github.com/acme/core/pull/188";
const STATES: [(&str, State); 3] = [
    ("Off", State::Rest),
    ("Disabled", State::Disabled),
    ("Focused", State::Focus),
];

/// What `two_step_danger_button` shows.
#[derive(Clone, Copy)]
enum TwoStep {
    Idle,
    Busy,
    Armed,
}

pub(super) fn page(state: &mut AppState) {
    state.mark_scene_fixture();
    state.scene_page = Some(view);
    state.push_toast("Toast: settings saved", false);
}

fn view(state: &AppState) -> El {
    let theme = &state.theme;
    let column = |cards: Vec<El>| col().w(COLUMN).gap(10.0).children(cards);
    col()
        .key("controls-page")
        .w_full()
        .h_full()
        .fill(theme.colors.canvas)
        // A forced state can't show the focus of one choice in a group.
        .on_mount(|_: &mut AppState, tx| tx.focus("segment0", true))
        .scroll(rune::ScrollSpec {
            stick_bottom: false,
        })
        .child(
            row()
                .w_full()
                .px(24.0)
                .py(12.0)
                .gap(16.0)
                .items_start()
                .flex_wrap()
                .child(column(vec![
                    buttons(theme),
                    pills(theme),
                    labels(theme),
                    progress(theme),
                ]))
                .child(column(vec![
                    switches(theme),
                    choices(theme),
                    tabs(state, theme),
                ]))
                .child(column(vec![fields(state, theme), messages(theme)])),
        )
}

fn card(title: &str, lines: Vec<El>, theme: &UsineTheme) -> El {
    panel_card(col(), theme)
        .w_full()
        .padding(10.0)
        .gap(7.0)
        .child(section_heading(title, None, None, theme))
        .children(lines)
}

/// The versions of one control, after its name.
fn line(name: &str, versions: impl IntoIterator<Item = El>, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text(name.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .w(NAME)
                .shrink_by(0.0),
        )
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(7.0)
                .center_y()
                .flex_wrap()
                .children(versions),
        )
}

/// `control` with the key by which `ui/tests_design/controls.rs` finds it. `version` is the label
/// of the state that the control shows.
fn sample(control: El, group: &str, version: &str) -> El {
    control.key(format!(
        "controls-{group}-{}",
        version.to_lowercase().replace(' ', "-")
    ))
}

/// `control` with the ring that Rune draws around it while it has the keyboard focus.
fn focused(control: El, radius: f32, theme: &UsineTheme) -> El {
    let ring = theme.kit.c.border_focus;
    row()
        .shrink_by(0.0)
        .radius(radius)
        .outline(2.0, 2.0, ring)
        .child(control)
}

fn buttons(theme: &UsineTheme) -> El {
    let kit = &theme.kit;
    let mut lines = Vec::new();
    for (name, group, size) in [
        ("Small", "button-small", ControlSize::Small),
        ("Regular", "button-regular", ControlSize::Regular),
        ("Large", "button-large", ControlSize::Large),
    ] {
        let button = |label: &str| {
            Button::new(label)
                .control_size(size)
                .on_press(|_: &mut AppState| {})
        };
        let neutral = |label| button(label).variant(ButtonVariant::Neutral);
        let states = STATES.map(|(label, state)| {
            let button = neutral(label).state(state).build(kit);
            sample(button, group, label)
        });
        let on = button("On").variant(ButtonVariant::Ghost).pressed(true);
        let on = sample(on.build(kit), group, "On");
        lines.push(line(name, states.into_iter().chain([on]), theme));
        let variants = [
            ("Contrast", ButtonVariant::Contrast),
            ("Outline", ButtonVariant::Outline),
            ("Ghost", ButtonVariant::Ghost),
            ("Muted", ButtonVariant::GhostMuted),
            ("Danger", ButtonVariant::Danger),
        ];
        let variants = variants.map(|(label, variant)| button(label).variant(variant).build(kit));
        lines.push(line("", variants, theme));
    }
    for (name, group, size) in [
        ("Icon small", "icon-small", ControlSize::Small),
        ("Icon regular", "icon-regular", ControlSize::Regular),
        ("Icon large", "icon-large", ControlSize::Large),
    ] {
        let button = |label: &str| {
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(size)
                .label(format!("{name}: {label}"))
                .on_press(|_: &mut AppState| {})
        };
        let states = STATES
            .map(|(label, state)| sample(button(label).state(state).build(kit), group, label));
        let on = sample(button("On").pressed(true).build(kit), group, "On");
        lines.push(line(name, states.into_iter().chain([on]), theme));
    }
    let two_step = |key, shown: TwoStep| {
        let (armed, busy) = match shown {
            TwoStep::Idle => (false, false),
            TwoStep::Busy => (false, true),
            TwoStep::Armed => (true, false),
        };
        let noop = |_: &mut AppState| {};
        two_step_danger_button(
            key, "Delete", "Confirm", "Cancel", armed, busy, noop, noop, noop, theme,
        )
    };
    lines.push(line(
        "Two steps",
        [
            two_step("controls-delete", TwoStep::Idle),
            two_step("controls-delete-busy", TwoStep::Busy),
            two_step("controls-delete-armed", TwoStep::Armed),
        ],
        theme,
    ));
    card("Buttons", lines, theme)
}

fn pills(theme: &UsineTheme) -> El {
    let c = &theme.colors;
    let choice = |label, on| {
        let pill = Pill::choice(label, on, theme)
            .build(theme)
            .role("button")
            .checked(on);
        sample(pill, "pill-choice", label)
    };
    let enabled = |label, on| {
        choice(label, on)
            .focusable(true)
            .on_press(|_: &mut AppState| {})
    };
    let removable = Pill::new("Removable").removable(
        "controls-pill-remove".to_owned(),
        "Remove".to_owned(),
        |_| {},
        theme,
    );
    let lines = vec![
        line(
            "Choice",
            [
                enabled("Off", false),
                enabled("On", true),
                choice("Disabled", false).opacity(0.5).disabled(true),
                focused(enabled("Focused", false), 999.0, theme),
            ],
            theme,
        ),
        line(
            "Sizes",
            [
                Pill::new("Compact").compact().build(theme),
                Pill::new("Default").build(theme),
                floating_pill(jump_pill(3, theme), theme),
            ],
            theme,
        ),
        line(
            "Actions",
            [
                removable.build(theme),
                external_pill(Pill::new("External"), URL.to_owned(), theme)
                    .key("controls-pill-external"),
                item_mark_el("pr", "pr-open", 188, Some(URL), theme).key("controls-item-mark"),
            ],
            theme,
        ),
        line(
            "Looks",
            [
                Pill::new("Outline").outline().build(theme),
                Pill::new("Solid").solid().build(theme),
                tone_pill("Tone", c.warning, theme),
                mono_chip("src/main.rs", theme),
            ],
            theme,
        ),
    ];
    card("Pills", lines, theme)
}

fn labels(theme: &UsineTheme) -> El {
    let c = &theme.colors;
    let chord = Chord::new(ChordKey::Char('k')).with(ChordMod::Primary);
    let states = ["Running", "Waiting", "Succeeded", "Failed"];
    let lines = vec![
        line(
            "State",
            states.map(|state| status_badge(state, None, theme)),
            theme,
        ),
        line(
            "Marks",
            states
                .map(|state| state_dot(state, theme))
                .into_iter()
                .chain(slot_bars(2, 4, theme))
                .chain([
                    count_pill(3, c.needs_you, false, theme),
                    count_pill(3, c.needs_you, true, theme),
                ]),
            theme,
        ),
        line(
            "Names",
            [
                worker_pill("local-worker", theme),
                described_label_chip("bug", Some("d73a4a"), None, theme),
            ],
            theme,
        ),
        line(
            "Keys",
            [
                keycaps(chord, theme),
                key_legend(&[chord], "Commands", theme),
            ],
            theme,
        ),
    ];
    card("Labels", lines, theme)
}

fn switches(theme: &UsineTheme) -> El {
    let switch =
        |name: &str, on: bool| Switch::new(format!("Switch, {name}"), on).on_toggle(|_| {});
    let shown = |name, on| sample(switch(name, on).build(theme), "switch", name);
    let disabled = |name, on| {
        let switch = switch(name, on).disabled(true);
        sample(switch.build(theme), "switch", name)
    };
    let checkbox = |name: &str, on: bool| Checkbox::new(name, on).on_toggle(|_| {});
    let checked = |name, on| sample(checkbox(name, on).build(theme), "checkbox", name);
    let locked = checkbox("disabled", true).disabled(true).build(theme);
    let lines = vec![
        line(
            "Switch",
            [
                shown("off", false),
                shown("on", true),
                disabled("disabled", false),
                disabled("on-disabled", true),
                focused(shown("focused", true), 999.0, theme),
                Switch::new("With its name", true)
                    .on_toggle(|_| {})
                    .show_label()
                    .build(theme),
            ],
            theme,
        ),
        SwitchRow::new("Switch row", true, ids::VIEW_REFRESH).build(theme),
        SwitchRow::new("Switch row, disabled", false, ids::VIEW_REFRESH)
            .disabled(true)
            .build(theme),
        line(
            "Checkbox",
            [
                checked("off", false),
                checked("on", true),
                sample(locked, "checkbox", "disabled"),
                focused(checked("focused", true), 6.0, theme),
                checkbox("With its details", true)
                    .code("tracker.create")
                    .detail("The plugin, and what it needs")
                    .build(theme),
            ],
            theme,
        ),
    ];
    card("On and off", lines, theme)
}

fn choices(theme: &UsineTheme) -> El {
    let segments = |key| {
        SegmentedControl::new(
            key,
            "Segments",
            [("off", "Off"), ("on", "On"), ("other", "Other")],
            "on",
        )
        .on_pick(|_, _, _| {})
    };
    let mark = || row().size(8.0, 8.0).radius(999.0).fill(theme.colors.accent);
    let long = ["Existing machine", "Hetzner", "Cloudflare", "A computer"];
    let wraps = SegmentedControl::new(
        "controls-segments-wrap",
        "Segments, in two rows",
        long.map(|label| (label, label)),
        "Cloudflare",
    );
    let select = |key, state| {
        Select::new(key, &["Select", "Other"])
            .appearance(SelectAppearance::Field)
            .width(92.0)
            .label("Select")
            .current(Some("Select"))
            .state(state)
            // The list of a closed select is empty.
            .build(&theme.kit, &mut Vec::new())
    };
    let mut lines = vec![
        line(
            "Segments",
            [
                segments("controls-segments").build(theme),
                segments("controls-segments-disabled")
                    .disabled(true)
                    .build(theme),
                segments("controls-segments-marks")
                    .marks(|value| (*value != "off").then(mark))
                    .build(theme),
            ],
            theme,
        ),
        line(
            "As tabs",
            [segments("controls-segments-tabs").as_tabs().build(theme)],
            theme,
        ),
        line("In rows", [wraps.on_pick(|_, _, _| {}).build(theme)], theme),
        line(
            "Select",
            [
                select("controls-select-off", State::Rest),
                select("controls-select-disabled", State::Disabled),
                select("controls-select-focused", State::Focus),
            ],
            theme,
        ),
    ];
    let options = ["Option", "Option, picked"].into_iter();
    let options = options.fold(
        OptionList::new("controls-options", "Options"),
        |list, label| {
            let picked = label != "Option";
            list.option(sanitize_key_segment(label), label, mark(), picked)
        },
    );
    lines.push(options.on_pick(|_, _| {}).build(theme));
    card("One of several", lines, theme)
}

fn tabs(state: &AppState, theme: &UsineTheme) -> El {
    let table = data_table(
        "controls",
        [Column::Flex("Table", 120.0), Column::Right("Runs", 60.0)],
    )
    .nested();
    let cell = |value: &str| {
        text(value.to_owned())
            .font(theme.kit.ty.small)
            .color(theme.colors.text)
    };
    let rows = [("core/implement", "12"), ("core/review", "7")]
        .map(|(name, runs)| table.row(row().py(4.0), [cell(name), cell(runs).align(Align::End)]));
    let on_and_off = [("on", "Window tab, on"), ("off", "Window tab, off")]
        .map(|(id, title)| TabItem::new(id, title).icon(&icons::TASKS));
    let strip = window_tabs(Some(INSIDE), theme)
        // A title and the close button fade into the card, not into the toolbar.
        .fill(theme.colors.panel)
        .tabs(on_and_off)
        .active(Some("on"))
        .on_select(|_: &mut AppState, _, _| {})
        .on_close(|_: &mut AppState, _, _| {});
    let lines = vec![
        row()
            .key("controls-window-tabs")
            .w_full()
            .child(strip.build(&theme.detail_kit())),
        page_tabs("controls-tabs", theme)
            .child(page_tab("controls-tab-on", "Tab, on", true, theme))
            .child(page_tab("controls-tab-off", "Tab, off", false, theme))
            .child(focused(
                page_tab("controls-tab-focused", "Tab, focused", false, theme),
                0.0,
                theme,
            )),
        table.build(rows, state, theme),
        nested_standard_card(theme)
            .child(fact_row("Fact", cell("In a nested card"), theme))
            .child(loading_skeleton_row(2, theme)),
        compact_empty_state("An empty state in a card", theme),
        gate_target_row(&icons::FOLDER, "Gate target", "/tmp/usine", theme),
    ];
    card("Page", lines, theme)
}

fn fields(state: &AppState, theme: &UsineTheme) -> El {
    let kit = &theme.kit;
    let input = |name: &str, state: State| {
        let input = TextInput::new(&TextEdit::new(name))
            .label(name)
            .width(Some(98.0))
            .state(state);
        sample(input.build(kit), "input", name)
    };
    let area = |name: &str| {
        TextArea::new(&TextEdit::new(name))
            .label(name)
            .width(Some(98.0))
    };
    let filter = |edit: &TextEdit| {
        filter_field(
            edit,
            "Filter",
            Some(140.0),
            |s| s.tasks_filter.entry("core".to_owned()).or_default(),
            theme,
        )
    };
    let typed = state.tasks_filter.get("core").cloned().unwrap_or_default();
    let numbers = STATES.map(|(label, state)| {
        let number = NumberField::new(&NumberFieldState::new(Some(5.0)))
            .label("Number")
            .stepper(true)
            .width(Some(98.0))
            .state(state);
        sample(number.build(kit), "number", label)
    });
    let invalid = TextInput::new(&TextEdit::new("On"))
        .label("Field with an error")
        .width(None)
        .invalid(true)
        .build(kit)
        .key("controls-input-invalid");
    let lines = vec![
        line(
            "Input",
            [
                input("Off", State::Rest),
                input("Disabled", State::Disabled),
                input("Focused", State::Focus),
            ],
            theme,
        ),
        line(
            "Text area",
            [
                area("Grows")
                    .auto_grow(2, 6)
                    .build(kit)
                    .key("controls-area-grows"),
                area("Disabled")
                    .rows(3)
                    .disabled(true)
                    .build(kit)
                    .key("controls-area-three-rows"),
                area("Four rows")
                    .rows(4)
                    .state(State::Focus)
                    .build(kit)
                    .key("controls-area-four-rows"),
            ],
            theme,
        ),
        line("Number", numbers, theme),
        line(
            "Filter",
            [
                filter(&typed).key("controls-filter"),
                filter(&TextEdit::new("review")).key("controls-filter-filled"),
            ],
            theme,
        ),
        field_divider(theme),
        field_block(
            "Field with an error",
            Some("The hint of the field."),
            Some("The error of the field."),
            invalid,
            theme,
        ),
        field_row(
            "Field row",
            Some("Its hint."),
            input("Field row", State::Rest),
            theme,
        ),
        dialog_footer(vec![
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .build(kit),
            Button::new("Dialog footer")
                .variant(ButtonVariant::Contrast)
                .build(kit),
        ]),
    ];
    card("Fields", lines, theme)
}

fn messages(theme: &UsineTheme) -> El {
    let callouts = [
        Callout::info().title("Callout, info"),
        Callout::success().title("Callout, success"),
        Callout::warning().title("Callout, warning"),
        Callout::danger().title("Callout, danger"),
        Callout::neutral().title("Callout, neutral"),
    ];
    let lines = callouts.map(|callout| callout.build(&theme.kit)).into();
    card("Messages", lines, theme)
}

fn progress(theme: &UsineTheme) -> El {
    let busy = [12.0, 14.0, 16.0].map(|size| usine_mark_running_el(size, theme));
    let bar = ProgressBar::new("Bar", Some(0.6)).build(theme);
    let named = ProgressBar::new("Bar with its name", Some(0.25))
        .value("1 of 4 parts")
        .tone(theme.colors.run_active)
        .captioned()
        .build(theme);
    let rings = [0.05, 0.6, 0.9]
        .map(|part| ProgressRing::new("Ring", part, "Part of a whole").build(theme));
    let lines = vec![
        line("Busy", busy, theme),
        line("Bar", [bar], theme),
        named,
        line("Ring", rings, theme),
    ];
    card("Progress", lines, theme)
}
