//! The scene with every control of `ui/components/` and the kit controls that the app uses.

use rune::{Align, Chord, ChordKey, ChordMod, El, TextEdit, col, row, text};
use rune_kit::{
    Button, ButtonVariant, Checkbox, ControlSize, IconButton, IconButtonVariant, NumberField,
    NumberFieldState, SegmentedControl, Select, SelectAppearance, State, TextArea, TextInput,
};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    Callout, Column, Pill, Switch, SwitchRow, choice_pills, compact_empty_state, count_pill,
    data_table, described_label_chip, dialog_footer, external_pill, fact_row, field_block,
    field_divider, field_row, filter_field, floating_pill, gate_target_row, item_mark_el,
    jump_pill, key_legend, keycaps, loading_skeleton_row, mono_chip, nested_standard_card,
    page_tab, page_tabs, panel_card, section_heading, slot_bars, state_dot, status_badge,
    tone_pill, two_step_danger_button, worker_pill,
};

const COLUMN: f32 = 426.0;
const NAME: f32 = 74.0;
const URL: &str = "https://github.com/acme/core/pull/188";
const STATES: [(&str, State); 3] = [
    ("Off", State::Rest),
    ("Disabled", State::Disabled),
    ("Focused", State::Focus),
];

pub(super) fn page(state: &mut AppState) {
    state.mark_scene_fixture();
    state.scene_page = Some(view);
    state.push_toast("Toast: settings saved", false);
    // A forced state can't show the focus of one choice in a group.
    rune::scene_focus("controls-choices-Off", true);
}

fn view(state: &AppState) -> El {
    let theme = &state.theme;
    let column = |cards: Vec<El>| col().w(COLUMN).gap(10.0).children(cards);
    col()
        .key("controls-page")
        .w_full()
        .h_full()
        .fill(theme.colors.canvas)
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
                .child(column(vec![buttons(theme), pills(theme), labels(theme)]))
                .child(column(vec![switches(theme), choices(theme), tabs(theme)]))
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
    for (name, size) in [
        ("Small", ControlSize::Small),
        ("Regular", ControlSize::Regular),
    ] {
        let button = |label: &str| {
            Button::new(label)
                .control_size(size)
                .on_press(|_: &mut AppState| {})
        };
        let neutral = |label| button(label).variant(ButtonVariant::Neutral);
        let states = STATES.map(|(label, state)| neutral(label).state(state).build(kit));
        let on = button("On").variant(ButtonVariant::Ghost).pressed(true);
        lines.push(line(name, states.into_iter().chain([on.build(kit)]), theme));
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
    for (name, size) in [
        ("Icon small", ControlSize::Small),
        ("Icon regular", ControlSize::Regular),
        ("Icon large", ControlSize::Large),
    ] {
        let button = |label: &str| {
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(size)
                .label(format!("{name}: {label}"))
                .on_press(|_: &mut AppState| {})
        };
        let states = STATES.map(|(label, state)| button(label).state(state).build(kit));
        let on = button("On").pressed(true).build(kit);
        lines.push(line(name, states.into_iter().chain([on]), theme));
    }
    let two_step = |key, armed, busy| {
        let noop = |_: &mut AppState| {};
        two_step_danger_button(
            key, "Delete", "Confirm", "Cancel", armed, busy, noop, noop, noop, theme,
        )
    };
    lines.push(line(
        "Two steps",
        [
            two_step("controls-delete", false, false),
            two_step("controls-delete-busy", false, true),
            two_step("controls-delete-armed", true, false),
        ],
        theme,
    ));
    card("Buttons", lines, theme)
}

fn pills(theme: &UsineTheme) -> El {
    let c = &theme.colors;
    let choice = |label, on| {
        Pill::choice(label, on, theme)
            .build(theme)
            .role("button")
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
                choice("Off", false),
                choice("On", true),
                choice("Disabled", false).opacity(0.5),
                focused(choice("Focused", false), 999.0, theme),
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
                external_pill(Pill::new("External"), URL.to_owned(), theme),
                item_mark_el("pr", "pr-open", 188, Some(URL), theme),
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
    let switch = |name: &str, on: bool| Switch::new(name, on).on_toggle(|_| {});
    let checkbox = |name: &str, on: bool| Checkbox::new(on).label(name).hide_label();
    let checkbox = |name, on, state| checkbox(name, on).state(state).build(&theme.kit);
    let lines = vec![
        line(
            "Switch",
            [
                switch("Switch, off", false).build(theme),
                switch("Switch, on", true).build(theme),
                switch("Switch, off and disabled", false)
                    .disabled(true)
                    .build(theme),
                switch("Switch, on and disabled", true)
                    .disabled(true)
                    .build(theme),
                focused(switch("Switch, focused", true).build(theme), 999.0, theme),
                switch("With its name", true).show_label().build(theme),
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
                checkbox("Checkbox, off", false, State::Rest),
                checkbox("Checkbox, on", true, State::Rest),
                checkbox("Checkbox, disabled", true, State::Disabled),
                checkbox("Checkbox, focused", true, State::Focus),
            ],
            theme,
        ),
    ];
    card("On and off", lines, theme)
}

fn choices(theme: &UsineTheme) -> El {
    let options = ["Off", "On", "Other"].map(|name| (name.to_owned(), name.to_owned()));
    let pills = |key, disabled| choice_pills(key, &options, "On", disabled, |_, _| {}, theme);
    let segments = || {
        SegmentedControl::new(&["Off", "On", "Other"], Some(1))
            .label("Segments")
            .fit()
            .on_pick(|_: &mut AppState, _, _| {})
    };
    let kit = theme.segmented_kit();
    let states = segments()
        .segment_state(0, State::Focus)
        .segment_state(2, State::Disabled);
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
    let lines = vec![
        line(
            "Segments",
            [segments().build(&kit), states.build(&kit)],
            theme,
        ),
        line("As tabs", [segments().as_tabs().build(&kit)], theme),
        line(
            "Choice pills",
            [
                pills("controls-choices", false),
                pills("controls-choices-off", true),
            ],
            theme,
        ),
        line(
            "Select",
            [
                select("controls-select", State::Rest),
                select("controls-select-off", State::Disabled),
                select("controls-select-focus", State::Focus),
            ],
            theme,
        ),
    ];
    card("One of several", lines, theme)
}

fn tabs(theme: &UsineTheme) -> El {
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
    let lines = vec![
        page_tabs("controls-tabs", theme)
            .child(page_tab("controls-tab-on", "Tab, on", true, theme))
            .child(page_tab("controls-tab-off", "Tab, off", false, theme))
            .child(focused(
                page_tab("controls-tab-focus", "Tab, focused", false, theme),
                0.0,
                theme,
            )),
        table.build(rows, theme),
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
        TextInput::new(&TextEdit::new(name))
            .label(name)
            .width(Some(98.0))
            .state(state)
            .build(kit)
    };
    let area = |name: &str| {
        TextArea::new(&TextEdit::new(name))
            .label(name)
            .width(Some(98.0))
    };
    let filter = |edit| filter_field(edit, "Filter", Some(140.0), |s| &mut s.tasks_filter, theme);
    let number = |state| {
        NumberField::new(&NumberFieldState::new(Some(5.0)))
            .label("Number")
            .stepper(true)
            .width(Some(98.0))
            .state(state)
            .build(kit)
    };
    let invalid = TextInput::new(&TextEdit::new("On"))
        .label("Field with an error")
        .width(None)
        .invalid(true)
        .build(kit);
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
                area("Grows").auto_grow(2, 6).build(kit),
                area("Disabled").rows(3).disabled(true).build(kit),
                area("Four rows").rows(4).state(State::Focus).build(kit),
            ],
            theme,
        ),
        line(
            "Number",
            [
                number(State::Rest),
                number(State::Disabled),
                number(State::Focus),
            ],
            theme,
        ),
        line(
            "Filter",
            [
                filter(&state.tasks_filter),
                filter(&TextEdit::new("review")),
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
