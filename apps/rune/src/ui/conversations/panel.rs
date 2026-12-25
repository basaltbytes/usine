//! Slide-over `ConversationPanel` overlay mountable over any route.

use rune::{El, Spring, SpringPair, Transition, Tx, col, row};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, scrim};

use crate::commands::{OpensPage, ids};
use crate::state::{AppState, ConversationPanelView};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{overlay_surface, with_shortcut_help};
use crate::ui::conversations::{composer, inbox, thread};

const PANEL_WIDTH: f32 = 512.0;

/// Mounts the slide-over `ConversationPanel` and its clickable backdrop scrim into `overlays`.
pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.conversation_panel.open || !state.shows_conversations() {
        return;
    }

    // Dismiss backdrop scrim covering the window behind the panel.
    overlays.push(
        scrim("conv-panel-backdrop", |s: &mut AppState| {
            s.close_conversation_panel();
        })
        .fill(theme.colors.overlay_scrim.alpha(0.45)),
    );

    let controls = panel_window_controls(state, theme);

    let body =
        match &state.conversation_panel.view {
            ConversationPanelView::Inbox => inbox::inbox_list_pane(state, Some(controls), theme),
            ConversationPanelView::New => {
                composer::new_conversation_view(state, true, Some(controls), theme)
            }
            ConversationPanelView::Thread(cid) => {
                if let Some(conv) = state.active_conversation.as_ref().filter(|c| {
                    c.conversation.id == *cid && state.conversation_error(cid).is_none()
                }) {
                    thread::thread_view(state, conv, true, Some(controls), theme)
                } else {
                    thread::pending_thread_view(state, cid, true, Some(controls), theme)
                }
            }
        };

    let card = overlay_surface(col(), theme)
        .key("conv-panel")
        .role("dialog")
        .label("Conversations")
        .w(PANEL_WIDTH)
        .min_h(0.0)
        .hit()
        .on_press(|_: &mut AppState| {})
        .child(body);

    overlays.push(
        card.pin(
            None,
            Some(56.0),
            Some(16.0),
            Some(crate::ui::shell::STATUS_BAR_HEIGHT + 16.0),
        )
        .transition(
            Transition::offset(PANEL_WIDTH + 24.0, 0.0)
                .fade_last(0.01)
                .springs(SpringPair::new(
                    Spring::new(0.42, 0.0),
                    Spring::new(0.42, 0.0),
                )),
        ),
    );
}

fn panel_window_controls(state: &AppState, theme: &UsineTheme) -> El {
    let open_page = IconButton::new(&icons::ARROW_UP_RIGHT)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Open conversations page")
        .help("Open conversations page")
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.follow_link_at_once(ids::SUPERVISOR_OPEN_PAGE, tx);
        })
        .build(&theme.kit)
        .opens_page(ids::SUPERVISOR_OPEN_PAGE)
        .key("conv-panel-popout");
    let chord = state.chord(ids::SUPERVISOR_OPEN_PAGE);
    row()
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .child(with_shortcut_help(open_page, chord))
        .child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Close")
                .help("Close conversations panel")
                .on_press(|s: &mut AppState| s.close_conversation_panel())
                .build(&theme.kit)
                .key("conv-panel-close"),
        )
}
