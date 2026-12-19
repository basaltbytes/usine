//! `LoopPreview` / `ResumeLoop` overlay dialog: inspect matching items, render sample prompts,
//! review evaluation failures, and optionally confirm resuming a paused loop.

use rune::{El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Dialog, Markdown, ScrollBar};
use usine_rune_core::api::types::{LoopPreviewItem, LoopPreviewResponse};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::flow::{FlowStream, short_name};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::loops::nodes::{stream_icon, stream_short_label};

/// Mounts the `LoopPreview` / `ResumeLoop` dialog into `overlays` when open.
pub fn mount_preview_dialog(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(modal) = &state.loops_ui.preview else {
        return;
    };

    let short = short_name(&modal.loop_name);
    let title = if modal.for_resume {
        format!("Resume {short}")
    } else {
        format!("Preview {short}")
    };

    let mut body = col().key("preview-dialog-body").w_full().gap(12.0);

    if modal.for_resume {
        body = body.child(
            text("Resuming allows this loop to open runs for matching items and starts the runs it held.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    if modal.loading {
        body = body.child(
            row().w_full().py(24.0).center().child(
                text("Loading preview…")
                    .font(theme.kit.ty.ui)
                    .color(theme.colors.subtext0),
            ),
        );
    } else if let Some(err) = &modal.error {
        body = body.child(
            Callout::danger()
                .title("Preview failed")
                .description(err.clone())
                .build(&theme.kit)
                .key("preview-error-callout"),
        );
    } else if let Some(data) = &modal.data {
        body = body.child(preview_loaded_body(
            &modal.loop_name,
            modal.selected_item_key.as_deref(),
            data,
            theme,
        ));
    }

    let loop_name_resume = modal.loop_name.clone();
    let mut footer = row().gap(8.0).child(
        Button::new(if modal.for_resume { "Cancel" } else { "Close" })
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| s.loops_ui.preview = None)
            .build(&theme.kit)
            .key("preview-close-btn"),
    );

    if modal.for_resume {
        footer = footer.child(
            Button::new("Resume loop")
                .icon(&icons::PLAY)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Regular)
                .disabled(modal.loading)
                .on_press(move |s: &mut AppState| {
                    s.send(AppCommand::ToggleLoopPause {
                        loop_name: loop_name_resume.clone(),
                        pause: false,
                    });
                    s.loops_ui.preview = None;
                })
                .build(&theme.kit)
                .key("preview-confirm-resume-btn"),
        );
    }

    Dialog::new("loop-preview-dialog", title)
        .open(true)
        .width(720.0)
        .height(560.0)
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| s.loops_ui.preview = None)
        .child(body)
        .footer(footer)
        .build(&theme.kit, overlays);
}

fn preview_loaded_body(
    loop_name: &str,
    selected_item_key: Option<&str>,
    data: &LoopPreviewResponse,
    theme: &UsineTheme,
) -> El {
    let mut out = col().w_full().gap(12.0);

    if FlowStream::from_wire(&data.stream) == Some(FlowStream::Schedule) {
        return out.child(
            text("Schedule loops run on ticks. There are no polled items to preview.")
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap(),
        );
    }

    let count_copy = format!(
        "{} matching {}{}",
        data.total,
        if data.total == 1 { "item" } else { "items" },
        if data.total as usize > data.items.len() {
            format!(" · showing {}", data.items.len())
        } else {
            String::new()
        }
    );
    out = out.child(
        text(count_copy)
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text),
    );

    if !data.repositories_without_items.is_empty() {
        out = out.child(
            text(format!(
                "No stored items for this stream yet: {}.",
                data.repositories_without_items.join(", ")
            ))
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .wrap(),
        );
    }

    if data.items.is_empty() {
        out = out.child(
            row()
                .w_full()
                .padding(16.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.base)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("No stored items match this loop.")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                ),
        );
    } else {
        let mut table = col()
            .w_full()
            .radius(theme.kit.radius.sm)
            .clip_rounded(theme.kit.radius.sm)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_subtle);
        for (idx, item) in data.items.iter().enumerate() {
            let is_sel = selected_item_key == Some(item.item_key.as_str());
            table = table.child(preview_item_row(loop_name, item, idx > 0, is_sel, theme));
        }
        out = out.child(table);
    }

    if let Some(prompt) = &data.prompt {
        out = out.child(
            col()
                .key("preview-rendered-prompt")
                .w_full()
                .padding(12.0)
                .gap(8.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.crust)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .justify_between()
                        .child(
                            text("Rendered prompt")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext1),
                        )
                        .child(
                            text(prompt.item_key.clone())
                                .font(theme.mono_sm())
                                .color(theme.colors.mauve),
                        ),
                )
                .child(
                    col()
                        .w_full()
                        .max_h(220.0)
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(
                            Markdown::new(&prompt.text)
                                .style(crate::ui::markdown::catppuccin_markdown_style(theme, false))
                                .scroll_wide(false)
                                .build(&theme.kit)
                                .key("preview-prompt-md"),
                        )
                        .scroll_bar_styled(theme.scroll_bar()),
                ),
        );
    }

    if !data.failures.is_empty() {
        let mut fail_col = col()
            .w_full()
            .padding(8.0)
            .gap(6.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.run_failed.alpha(0.12))
            .border(1.0, tone_border(theme.colors.run_failed))
            .child(
                text("Evaluation failures")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.run_failed),
            );
        for f in &data.failures {
            fail_col = fail_col.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(
                        text(f.item_key.clone())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                    )
                    .child(
                        text(f.message.clone())
                            .font(theme.kit.ty.small)
                            .color(theme.colors.run_failed)
                            .wrap()
                            .shrink(),
                    ),
            );
        }
        out = out.child(fail_col);
    }

    out
}

fn preview_item_row(
    loop_name: &str,
    item: &LoopPreviewItem,
    top_border: bool,
    selected: bool,
    theme: &UsineTheme,
) -> El {
    let stream = FlowStream::from_wire(&item.kind).unwrap_or(FlowStream::Issue);
    let lp_name = loop_name.to_owned();
    let item_key = item.item_key.clone();

    let mut r = row()
        .key(format!("preview-item-{}", item.item_key))
        .w_full()
        .px(8.0)
        .py(8.0)
        .gap(8.0)
        .center_y()
        .fill(if selected {
            theme.colors.surface0
        } else {
            rune::Color::TRANSPARENT
        });
    if top_border {
        r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }

    r.child(
        row()
            .h(20.0)
            .px(6.0)
            .gap(4.0)
            .center_y()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface0)
            .child(icon(stream_icon(&stream), 11.0).color(theme.colors.mauve))
            .child(
                text(stream_short_label(&stream))
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
            ),
    )
    .child(
        text(format!("#{}", item.number))
            .font(theme.mono_sm())
            .color(theme.colors.subtext0),
    )
    .child(
        text(item.title.clone())
            .font(theme.kit.ty.small)
            .color(theme.colors.text)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    )
    .child(
        text(format!("P{}", item.priority))
            .font(theme.mono_sm())
            .color(theme.colors.overlay0),
    )
    .child(
        Button::new("Render prompt")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut AppState| {
                let val = s
                    .loops_ui
                    .effective_loop_pair(&lp_name)
                    .map(|(_, val, _)| val);
                if let Some(m) = s.loops_ui.preview.as_mut() {
                    m.selected_item_key = Some(item_key.clone());
                }
                s.send(AppCommand::PreviewLoop {
                    name: lp_name.clone(),
                    value: val,
                    item_key: Some(item_key.clone()),
                });
            })
            .build(&theme.kit)
            .key(format!("preview-render-{}", item.item_key)),
    )
    .child(el())
}
