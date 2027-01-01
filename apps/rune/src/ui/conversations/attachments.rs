use rune::{Cursor, El, FileDialogOptions, SurfaceFit, Tx, col, el, row, text};
use usine_rune_core::api::types::{ATTACHMENT_LIMIT, Attachment};
use usine_rune_core::commands::AppCommand;

use crate::state::{AppState, Composer, DraftFiles};
use crate::theme::UsineTheme;
use crate::ui::components::Pill;
use crate::ui::markdown::sanitize_key_segment;

const FILE_PILL_MAX_W: f32 = 190.0;

pub(crate) fn with_files(
    input: El,
    target: Composer,
    draft: &DraftFiles,
    sending: bool,
    controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let busy = sending || draft.reading.is_some();
    let picker = target.clone();
    let mut button = text(if draft.reading.is_some() {
        "Reading files…"
    } else {
        "+ Attach files"
    })
    .key("attach-files")
    .role("button")
    .font(theme.kit.ty.small_medium)
    .color(theme.ink(theme.colors.accent))
    .help(ATTACHMENT_LIMIT)
    .py(4.0);
    if !busy {
        button = button
            .cursor(Cursor::Pointer)
            .on_press(move |_: &mut AppState, tx: &mut Tx| {
                let picker = picker.clone();
                tx.open_files(
                    FileDialogOptions::default(),
                    move |s: &mut AppState, result, tx| match result {
                        Ok(Some(paths)) => picker.read(s, paths),
                        Ok(None) => {}
                        Err(err) => s.push_toast_tx(err.0, true, tx),
                    },
                );
            });
    }
    let mut chips = row().gap(6.0).center_y().flex_wrap().child(button);
    for (index, file) in draft.files.iter().enumerate() {
        let remove = target.clone();
        let mut chip = Pill::new(file.name.clone())
            .ink(theme.colors.text)
            .max_w(FILE_PILL_MAX_W);
        if !busy {
            chip = chip.removable(
                format!("remove-file-{index}"),
                format!("Remove {}", file.name),
                move |s: &mut AppState| {
                    if let Some(draft) = remove.draft_mut(s)
                        && index < draft.files.len()
                    {
                        draft.files.remove(index);
                        draft.error = None;
                    }
                },
                theme,
            );
        }
        let chip = chip.build(theme);
        chips = chips.child(chip);
    }
    let bar = match controls {
        None => chips.w_full(),
        Some(controls) => row()
            .w_full()
            .gap(8.0)
            .flex_wrap()
            .items_start()
            .child(chips.grow(1.0).shrink().min_w(120.0))
            // As high as the button to attach files, so that both start on one center line.
            .child(controls.py(2.0)),
    };
    let mut body = col().w_full().gap(4.0).child(input).child(bar);
    if let Some(error) = &draft.error {
        body = body.child(
            text(error.clone())
                .role("alert")
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
        );
    }
    if !busy {
        body = body.on_drop_files(move |s: &mut AppState, paths, _| target.read(s, paths.to_vec()));
    }
    body
}

pub(super) fn attachment_el(
    state: &AppState,
    conversation_id: &str,
    file: &Attachment,
    theme: &UsineTheme,
) -> El {
    let mut block = col().gap(4.0).max_w(280.0);
    if file.is_image() {
        let preview = match state.conversation_ui.previews.get(&file.id) {
            // Rune can stretch an image whose decode finishes during the paint, and a rebuilt
            // element with the same pixels keeps that paint.
            Some(Ok(image)) if !image.is_ready() => {
                el().size(248.0, 156.0).fill(theme.colors.surface)
            }
            Some(Ok(image)) => el()
                .size(248.0, 156.0)
                .pixels_fit(image.pixels(), SurfaceFit::Fit)
                .label(file.name.clone()),
            Some(Err(error)) => text("Preview unavailable")
                .help(error.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
            None => {
                let cid = conversation_id.to_owned();
                let image = file.clone();
                el().size(248.0, 156.0).fill(theme.colors.surface).on_mount(
                    move |s: &mut AppState, _| {
                        s.send(AppCommand::DownloadAttachment {
                            conversation_id: cid.clone(),
                            file: image.clone(),
                            destination: None,
                        });
                    },
                )
            }
        };
        block = block.child(preview.key(format!("preview-{}", sanitize_key_segment(&file.id))));
    }
    let cid = conversation_id.to_owned();
    let download = file.clone();
    let label = format!("Download {}", file.name);
    block.child(
        text(format!("↓ {}", file.name))
            .key(format!("download-{}", sanitize_key_segment(&file.id)))
            .font(theme.kit.ty.small_medium)
            .color(theme.ink(theme.colors.info))
            .wrap()
            .role("button")
            .label(label.clone())
            .help(label)
            .cursor(Cursor::Pointer)
            .on_press(move |_: &mut AppState, tx: &mut Tx| {
                let file = download.clone();
                let conversation_id = cid.clone();
                let name = file.name.replace(['/', '\\', ':'], "_");
                let options = FileDialogOptions {
                    file_name: (!matches!(name.as_str(), "." | ".." | "")).then_some(name),
                    ..Default::default()
                };
                tx.save_file(options, move |s: &mut AppState, result, tx| match result {
                    Ok(Some(path)) => s.send(AppCommand::DownloadAttachment {
                        conversation_id,
                        file,
                        destination: Some(path),
                    }),
                    Ok(None) => {}
                    Err(err) => s.push_toast_tx(err.0, true, tx),
                });
            }),
    )
}
