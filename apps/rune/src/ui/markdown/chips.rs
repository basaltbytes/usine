use super::sanitize_key_segment;
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::read::DetailPrefetch;
use crate::ui::components::{github_label_chip_with_max_w, item_state_icon, usine_mark_running_el};
use rune::{Cursor, El, TextStyle, el, icon, row, text};
use usine_rune_core::api::types::is_pr_kind;
use usine_rune_core::references::{
    ReferencePlace, ResolvedLabelRef, ResolvedRunRef, ResolvedTaskRef,
};

// Inline boxes wrap as a unit. Leave room for the thread padding in a narrow split view.
const MAX_TASK_CHIP_WIDTH: f32 = 288.0;
const CHIP_PADDING: f32 = 6.0;
const CHIP_GAP: f32 = 4.0;
const MAX_SENTENCE_TITLE_WIDTH: f32 = 160.0;
const MAX_HEADING_TITLE_WIDTH: f32 = 220.0;
const MAX_STATUS_TEXT_WIDTH: f32 = 160.0;
const MAX_RUN_LABEL_WIDTH: f32 = 160.0;
const MAX_LABEL_TEXT_WIDTH: f32 = 140.0;
pub(super) const CHIP_HEIGHT: f32 = 22.0;
pub(super) const LABEL_CHIP_HEIGHT: f32 = 20.0;

pub(super) fn measure_width(label: &str, style: TextStyle) -> f32 {
    let w = rune::text::measure(label, &[], style, None).0;
    if w.is_finite() { w.max(0.0) } else { 0.0 }
}

pub(super) fn build_task_chip(
    task: &ResolvedTaskRef,
    place: ReferencePlace,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let cell = place == ReferencePlace::Cell;
    let glyph = item_state_icon(&task.kind, &task.state);
    let tone = theme.colors.item_state_tone(&task.state);
    let num_text = format!("#{}", task.number);
    let num_font = theme.mono_sm();
    let title_font = theme.kit.ty.small;
    let status_font = theme.kit.ty.small;

    let num_w = measure_width(&num_text, num_font);
    let mark_w = 12.5 + CHIP_GAP + num_w;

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

    let title_part: Option<(String, f32)> = if !cell && !task.title.is_empty() {
        let cap = if place == ReferencePlace::Text {
            MAX_SENTENCE_TITLE_WIDTH
        } else {
            MAX_HEADING_TITLE_WIDTH
        };
        let raw_w = measure_width(&task.title, title_font);
        let capped_w = raw_w.min(cap).ceil();
        content_w += capped_w;
        parts_count += 1;
        // Pass `cap` (not tight `capped_w`) to layout so Retina 2× sub-pixel shaping never
        // falsely truncates short titles.
        Some((task.title.clone(), cap))
    } else {
        None
    };

    let is_done = task.linked_done_pr.is_some()
        || task.status_words.as_deref() == Some("Done")
        || task.status_state.as_deref() == Some("Done");

    let status_part: Option<(El, f32)> = if is_done {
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
                    .color(theme.colors.text_muted)
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            12.0 + CHIP_GAP + words_w
        };
        content_w += w;
        parts_count += 1;
        Some((st_row, w))
    } else if let (Some(st_state), Some(words)) =
        (task.status_state.as_deref(), task.status_words.as_deref())
    {
        let running = st_state.eq_ignore_ascii_case("running");
        let (indicator, ind_w) = if running {
            (usine_mark_running_el(11.0, theme), 11.0)
        } else {
            (
                el().size(6.0, 6.0)
                    .radius(999.0)
                    .shrink_by(0.0)
                    .fill(theme.colors.state_tone(st_state))
                    .a11y_hidden(),
                6.0,
            )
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
                    .color(theme.colors.text_muted)
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            ind_w + CHIP_GAP + words_w
        };
        content_w += w;
        parts_count += 1;
        Some((st_row, w))
    } else {
        None
    };

    let gaps_w = (parts_count.saturating_sub(1) as f32) * CHIP_GAP;
    let total_w = (2.0 * CHIP_PADDING + content_w + gaps_w + 1.0)
        .ceil()
        .min(MAX_TASK_CHIP_WIDTH);

    let project = task.project_id.clone();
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

    let mut chip = row()
        .key(format!("ref-task-{key_prefix}-{number}-{idx}"))
        .h(CHIP_HEIGHT)
        .px(CHIP_PADDING)
        .gap(CHIP_GAP)
        .center_y()
        .justify_center()
        .radius(999.0)
        .fill(theme.colors.surface.alpha(0.35))
        .hover(theme.colors.surface.alpha(0.75))
        .border(1.0, theme.colors.border_input)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .on_press(move |s: &mut AppState| {
            s.close_conversation_panel();
            s.close_run_drawer();
            s.request_navigate(Route::TaskDetail {
                project: project.clone(),
                repository: repository.clone(),
                number,
            });
            s.supply_task_preview(&repository, number, preview.clone());
        })
        .child(
            row()
                .gap(CHIP_GAP)
                .center_y()
                .shrink_by(0.0)
                .child(icon(glyph, 12.5).color(tone).a11y_hidden())
                .child(text(num_text).font(num_font).color(tone)),
        );

    if let Some((title_str, cap)) = title_part {
        chip = chip.child(
            text(title_str)
                .font(title_font)
                .color(theme.colors.text)
                .max_w(cap)
                .truncate()
                .shrink()
                .min_w(0.0),
        );
    }
    if let Some((st_el, _)) = status_part {
        chip = chip.child(st_el);
    }

    (chip, total_w)
}

pub(super) fn build_run_chip(
    run: &ResolvedRunRef,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let short_id: String = run.run_id.chars().take(8).collect();
    let (label_str, label_font) = match run.loop_name.as_deref() {
        Some(lp) if !lp.is_empty() => (lp.to_owned(), theme.kit.ty.small_medium),
        _ => (short_id.clone(), theme.mono_sm()),
    };
    let (indicator, ind_w) = match run.state.as_deref() {
        Some(st) if st.eq_ignore_ascii_case("running") => {
            (usine_mark_running_el(12.0, theme), 12.0)
        }
        Some(st) => (
            el().size(6.0, 6.0)
                .radius(999.0)
                .shrink_by(0.0)
                .fill(theme.colors.state_tone(st))
                .a11y_hidden(),
            6.0,
        ),
        None => (
            icon(&icons::TERMINAL, 12.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
            12.0,
        ),
    };

    let label_w = measure_width(&label_str, label_font)
        .min(MAX_RUN_LABEL_WIDTH)
        .ceil();
    let total_w = (2.0 * CHIP_PADDING + ind_w + CHIP_GAP + label_w + 1.0).ceil();
    let tooltip = match run.state.as_deref() {
        Some(st) => format!("Run {short_id} · {st}"),
        None => format!("Open run {short_id}"),
    };
    let run_id = run.run_id.clone();

    let chip = row()
        .key(format!("ref-run-{key_prefix}-{short_id}-{idx}"))
        .h(CHIP_HEIGHT)
        .px(CHIP_PADDING)
        .gap(CHIP_GAP)
        .center_y()
        .justify_center()
        .radius(999.0)
        .fill(theme.colors.surface.alpha(0.35))
        .hover(theme.colors.surface.alpha(0.75))
        .border(1.0, theme.colors.border_input)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .prefetch_run(&run_id)
        .on_press(move |s: &mut AppState| {
            s.close_conversation_panel();
            s.open_run_drawer(run_id.clone());
        })
        .child(indicator)
        .child(
            text(label_str)
                .font(label_font)
                .color(theme.colors.text)
                .max_w(MAX_RUN_LABEL_WIDTH)
                .truncate()
                .shrink()
                .min_w(0.0),
        );

    (chip, total_w)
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
    let total_w = (2.0 * CHIP_PADDING + text_w + 1.0).ceil();
    let safe_name = sanitize_key_segment(&label.name);
    let chip = github_label_chip_with_max_w(
        &label.name,
        label.color_hex.as_deref(),
        Some(MAX_LABEL_TEXT_WIDTH),
        theme,
    )
    .key(format!("ref-label-{key_prefix}-{safe_name}-{idx}"));
    (chip, total_w)
}
