use super::sanitize_key_segment;
use crate::commands::{OpensPage, ids, task_target};
use crate::state::{AppState, RowItem};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::row_menu::HasRowMenu;
use crate::ui::components::{
    PILL_GAP, Pill, PillSize, dot_mark, item_state_icon, label_pill, state_mark,
    usine_mark_running_el, with_shortcut_help,
};
use rune::{Cursor, El, TextStyle, Tx, icon, row, text};
use usine_rune_core::api::types::is_pr_kind;
use usine_rune_core::references::{
    ReferencePlace, ResolvedLabelRef, ResolvedRunRef, ResolvedTaskRef,
};

// Inline boxes wrap as a unit. Leave room for the thread padding in a narrow split view.
const MAX_TASK_CHIP_WIDTH: f32 = 320.0;
const CHIP_GAP: f32 = PILL_GAP;
const MAX_SENTENCE_TITLE_WIDTH: f32 = 160.0;
const MAX_HEADING_TITLE_WIDTH: f32 = 220.0;
const MAX_STATUS_TEXT_WIDTH: f32 = 160.0;
const MAX_RUN_LABEL_WIDTH: f32 = 160.0;
const MAX_LABEL_TEXT_WIDTH: f32 = 140.0;
pub(super) const CHIP_HEIGHT: f32 = PillSize::Default.height();

pub(super) fn measure_width(label: &str, style: TextStyle) -> f32 {
    let w = rune::text::measure(label, &[], style, None).0;
    if w.is_finite() { w.max(0.0) } else { 0.0 }
}

pub(super) fn build_task_chip(
    task: &ResolvedTaskRef,
    place: ReferencePlace,
    key_prefix: &str,
    idx: usize,
    state: &AppState,
    theme: &UsineTheme,
) -> (El, f32) {
    let cell = place == ReferencePlace::Cell;
    let glyph = item_state_icon(&task.kind, &task.state);
    let tone = theme.colors.item_state_tone(&task.state);
    let num_text = format!("#{}", task.number);
    let font = theme.kit.ty.small_medium;
    let status_font = theme.kit.ty.small;

    let mark_w = 12.0 + CHIP_GAP + measure_width(&num_text, font);

    let kind_word = if is_pr_kind(&task.kind) || task.state.starts_with("pr-") {
        "Pull request"
    } else {
        "Issue"
    };
    let tooltip = match task.status_words.as_deref() {
        Some(words) if !task.title.is_empty() => {
            format!("{kind_word} #{} — {} · {words}", task.number, task.title)
        }
        Some(words) => format!("{kind_word} #{} · {words}", task.number),
        None if !task.title.is_empty() => format!("{kind_word} #{} — {}", task.number, task.title),
        None => format!("{kind_word} #{}", task.number),
    };

    let mut content_w = mark_w;
    let mut parts_count = 1usize;

    let title = if !cell && !task.title.is_empty() {
        let cap = if place == ReferencePlace::Text {
            MAX_SENTENCE_TITLE_WIDTH
        } else {
            MAX_HEADING_TITLE_WIDTH
        };
        content_w += measure_width(&task.title, font).min(cap).ceil();
        parts_count += 1;
        Some(task.title.clone())
    } else {
        None
    };

    let is_done = task.linked_done_pr.is_some()
        || task.status_words.as_deref() == Some("Done")
        || task.status_state.as_deref() == Some("Done");

    let status = if is_done {
        let words = "Done";
        let words_w = if cell {
            0.0
        } else {
            measure_width(words, status_font)
                .min(MAX_STATUS_TEXT_WIDTH)
                .ceil()
        };
        let mut st_row = row().gap(CHIP_GAP).center_y().shrink_by(0.0).child(
            icon(&icons::PR_MERGED, 12.0)
                .color(theme.colors.accent)
                .a11y_hidden(),
        );
        let w = if cell {
            12.0
        } else {
            st_row = st_row.child(
                text(words)
                    .font(status_font)
                    .color(theme.control_ink(theme.colors.text_muted))
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            12.0 + CHIP_GAP + words_w
        };
        content_w += w;
        parts_count += 1;
        Some(st_row)
    } else if let (Some(st_state), Some(words)) =
        (task.status_state.as_deref(), task.status_words.as_deref())
    {
        let running = st_state.eq_ignore_ascii_case("running");
        let (indicator, ind_w) = if running {
            (usine_mark_running_el(11.0, theme), 11.0)
        } else {
            (dot_mark(theme.colors.state_tone(st_state)), 6.0)
        };
        let mut st_row = row()
            .gap(CHIP_GAP)
            .center_y()
            .shrink_by(0.0)
            .child(indicator);
        let w = if cell {
            ind_w
        } else {
            let words_w = measure_width(words, status_font)
                .min(MAX_STATUS_TEXT_WIDTH)
                .ceil();
            st_row = st_row.child(
                text(words.to_owned())
                    .font(status_font)
                    .color(theme.control_ink(theme.colors.text_muted))
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            ind_w + CHIP_GAP + words_w
        };
        content_w += w;
        parts_count += 1;
        Some(st_row)
    } else {
        None
    };

    let gaps_w = (parts_count.saturating_sub(1) as f32) * CHIP_GAP;
    let total_w = PillSize::Default
        .width(content_w + gaps_w)
        .min(MAX_TASK_CHIP_WIDTH);

    let command = task_target(&task.project_id, &task.repository, task.number);
    let chord = state.chord(command.clone());
    let repository = task.repository.clone();
    let number = task.number;
    let preview = crate::state::TaskPreview {
        title: task.title.clone(),
        kind: task.kind.clone(),
        state: task.state.clone(),
        lane: None,
        labels: Vec::new(),
        run_state: task
            .status_words
            .clone()
            .or_else(|| task.status_state.clone()),
    };

    let mark = icon(glyph, 12.0).color(tone).a11y_hidden();
    let mut pill = match title {
        Some(title) => Pill::new(title).ink(theme.colors.text).lead(
            row()
                .gap(CHIP_GAP)
                .center_y()
                .shrink_by(0.0)
                .child(mark)
                .child(
                    text(num_text)
                        .font(font)
                        .color(theme.control_ink(tone))
                        .nowrap(),
                ),
        ),
        None => Pill::new(num_text).ink(tone).lead(mark),
    }
    .max_w(total_w)
    .pressable();
    if let Some(status) = status {
        pill = pill.trail(status);
    }
    let key = format!("ref-task-{key_prefix}-{number}-{idx}");
    let of = RowItem::Link {
        chip: Some(key.clone()),
        page: command.clone(),
    };
    let chip = lit_chip(pill.build(theme), state.row_menu_open(&of), theme)
        .key(key)
        .row_menu(of)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .opens_page(command.clone())
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            if s.follow_from_cover(command.clone(), tx) {
                s.supply_task_preview(&repository, number, preview.clone());
            }
        });

    (with_shortcut_help(chip, chord), total_w)
}

/// Shows the chip as under the pointer while its menu is open.
fn lit_chip(chip: El, lit: bool, theme: &UsineTheme) -> El {
    if lit {
        chip.fill(theme.lit_control())
    } else {
        chip
    }
}

/// The key of [`run_chip`] under `prefix`.
fn run_chip_key(run_id: &str, prefix: &str, idx: usize) -> String {
    format!("ref-run-{prefix}-{}-{idx}", short_id(run_id))
}

fn short_id(run_id: &str) -> String {
    run_id.chars().take(8).collect()
}

/// The chip of a run outside of prose, which Tab reaches, and its key: the mark of its state and its loop, or its short
/// ID when the app doesn't know them.
pub(crate) fn run_chip(
    run: &ResolvedRunRef,
    key_prefix: &str,
    state: &AppState,
    theme: &UsineTheme,
) -> (El, String) {
    let (chip, _) = build_run_chip(run, key_prefix, 0, state, theme);
    let chip = chip.focusable(true);
    (chip, run_chip_key(&run.run_id, key_prefix, 0))
}

pub(super) fn build_run_chip(
    run: &ResolvedRunRef,
    key_prefix: &str,
    idx: usize,
    state: &AppState,
    theme: &UsineTheme,
) -> (El, f32) {
    let short_id = short_id(&run.run_id);
    let label = match run.loop_name.as_deref() {
        Some(lp) if !lp.is_empty() => lp.to_owned(),
        _ => short_id.clone(),
    };
    let (indicator, ind_w) = match run.state.as_deref() {
        Some(st) if st.eq_ignore_ascii_case("running") => (state_mark(st, theme), 12.0),
        Some(st) => (state_mark(st, theme), 6.0),
        None => (
            icon(&icons::TERMINAL, 12.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
            12.0,
        ),
    };

    let label_w = measure_width(&label, theme.kit.ty.small_medium)
        .min(MAX_RUN_LABEL_WIDTH)
        .ceil();
    let total_w = PillSize::Default.width(ind_w + CHIP_GAP + label_w);
    let tooltip = match run.state.as_deref() {
        Some(st) => format!("Run {short_id} · {st}"),
        None => format!("Open run {short_id}"),
    };
    let run_id = run.run_id.clone();
    let chord = state.chord(ids::RUN_OPEN.on(run_id.as_str()));

    let key = run_chip_key(&run.run_id, key_prefix, idx);
    let of = RowItem::Link {
        chip: Some(key.clone()),
        page: ids::RUN_OPEN.on(run_id.as_str()),
    };
    let chip = Pill::new(label)
        .ink(theme.colors.text)
        .lead(indicator)
        .max_w(total_w)
        .pressable()
        .build(theme);
    let chip = lit_chip(chip, state.row_menu_open(&of), theme)
        .key(key)
        .row_menu(of)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .prefetch_run(&run_id)
        .opens_page(ids::RUN_OPEN.on(run_id.as_str()))
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            if !s.asks_for_tab(tx) {
                s.close_conversation_panel();
            }
            s.follow_link(ids::RUN_OPEN.on(run_id.as_str()), tx);
        });

    (with_shortcut_help(chip, chord), total_w)
}

pub(super) fn build_label_chip(
    label: &ResolvedLabelRef,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let text_w = measure_width(&label.name, theme.kit.ty.small_medium)
        .min(MAX_LABEL_TEXT_WIDTH)
        .ceil();
    let total_w = PillSize::Default.width(text_w);
    let safe_name = sanitize_key_segment(&label.name);
    let chip = label_pill(&label.name, label.color_hex.as_deref())
        .max_w(total_w)
        .build(theme)
        .key(format!("ref-label-{key_prefix}-{safe_name}-{idx}"));
    (chip, total_w)
}
