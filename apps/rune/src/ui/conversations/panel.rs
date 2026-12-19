//! Slide-over `ConversationPanel` overlay mountable over any route.

use rune::{El, Spring, SpringPair, Transition, Tx, col, row};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, scrim};

use crate::state::{AppState, ConversationPanelView};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::with_raised_shadow;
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

    let controls = panel_window_controls(theme);

    let body = match &state.conversation_panel.view {
        ConversationPanelView::Inbox => inbox::inbox_list_pane(state, true, Some(controls), theme),
        ConversationPanelView::New => {
            composer::new_conversation_view(state, true, Some(controls), theme)
        }
        ConversationPanelView::Thread(cid) => {
            if let Some(conv) = state
                .active_conversation
                .as_ref()
                .filter(|c| c.conversation.id == *cid)
            {
                thread::thread_view(state, conv, true, Some(controls), theme)
            } else {
                thread::loading_thread_view(cid, true, Some(controls), theme)
            }
        }
    };

    let card = col()
        .key("conv-panel")
        .role("dialog")
        .label("Conversations")
        .w(PANEL_WIDTH)
        .min_h(0.0)
        .fill(theme.colors.base)
        .radius(theme.kit.radius.lg)
        .clip_rounded(theme.kit.radius.lg)
        .border(1.0, theme.colors.border_overlay)
        .border_layout()
        .hit()
        .on_press(|_: &mut AppState| {})
        .child(body);

    overlays.push(
        with_raised_shadow(card)
            .pin(None, Some(56.0), Some(16.0), Some(16.0))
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

fn panel_window_controls(theme: &UsineTheme) -> El {
    row()
        .gap(4.0)
        .center_y()
        .shrink_by(0.0)
        .child(
            IconButton::new(&icons::ARROW_UP_RIGHT)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Open conversations page")
                .help("Open conversations page")
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    tx.instant();
                    s.pop_out_conversation_panel();
                })
                .build(&theme.kit)
                .key("conv-panel-popout"),
        )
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
