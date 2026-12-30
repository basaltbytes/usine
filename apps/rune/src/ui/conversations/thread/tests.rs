use std::path::PathBuf;

use rune::{Env, Runtime};
use serde_json::json;
use usine_rune_core::api::types::{
    ATTACHMENT_LIMIT, AttachmentUpload, AuthMember, BoardLaneView, Can, ConversationMessageView,
    ConversationRecord, ConversationStatusView, ConversationView, InstanceCan,
    MAX_ATTACHMENT_BYTES, Message, TurnView, Uploads,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::short_anchor_reference;
use crate::state::{AppState, ConversationPanelView, Route};
use crate::ui::tests_design::check_light;
use crate::ui::tests_layout::{accessibility_node, mount_scene};
use crate::ui::view;

#[test]
fn short_anchor_reference_truncates_multibyte_french_and_emoji_by_char_boundary() {
    assert_eq!(short_anchor_reference("abcdef123456"), "abcdef123456");
    assert_eq!(short_anchor_reference("abcdef1234567890"), "abcdef12…");

    // Multi-byte French string whose UTF-8 byte length exceeds 12 (15 bytes) while char count is 10.
    let short_french = "café-éàü-é";
    assert!(short_french.len() > 12 && short_french.chars().count() <= 12);
    assert_eq!(short_anchor_reference(short_french), short_french);

    // Long multi-byte French string (byte index 8 splits 'é' in "référence-éàü-longue").
    let long_french = "référence-éàü-longue";
    assert_eq!(short_anchor_reference(long_french), "référenc…");

    // Pure 4-byte emoji reference (> 12 chars).
    let emojis = "🚀✨🔥🎉🐛💡🔧🧪🎯⚡🌟🎨🚀";
    assert_eq!(short_anchor_reference(emojis), "🚀✨🔥🎉🐛💡🔧🧪…");
}

#[test]
fn conversation_thread_virtualizes_80_turns_and_preserves_scroll_anchor_with_zero_paint_keep_mismatches()
 {
    let mut messages = Vec::new();
    let mut turns = Vec::new();
    for i in 1..=80u64 {
        let prompt_seq = i * 2 - 1;
        let reply_seq = i * 2;
        let tid = format!("turn-{i}");
        messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-long".to_owned(),
            sequence: prompt_seq,
            turn: tid.clone(),
            format: "text".to_owned(),
            body: json!(format!("Question #{i}: check status of pipeline step {i}.")),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            role: "member".to_owned(),
            author: Some("operator".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-long".to_owned(),
            sequence: reply_seq,
            turn: tid.clone(),
            format: "text".to_owned(),
            body: json!(format!(
                "Answer #{i}: verified pipeline step {i} and confirmed all checks completed cleanly."
            )),
            created_at: "2026-12-08T21:00:05Z".to_owned(),
            role: "supervisor".to_owned(),
            author: Some("supervisor".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        turns.push(TurnView {
            id: tid,
            conversation: "conv-long".to_owned(),
            member: AuthMember {
                id: 1,
                login: "operator".to_owned(),
            },
            message: prompt_seq,
            reply: reply_seq.to_string(),
            queued_at: "2026-12-08T21:00:00Z".to_owned(),
            state: json!({ "_tag": "Succeeded" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
    }

    let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-virtual"), None);
    state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
    state.route = Route::Conversations;
    state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    state.conversation_ui.selected_conversation_id = Some("conv-long".to_owned());
    state.active_conversation = Some(ConversationView {
        conversation: ConversationRecord {
            id: "conv-long".to_owned(),
            title: "Long supervisor session".to_owned(),
            scope: json!({ "_tag": "Instance" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            place: Default::default(),
        },
        messages,
        turns,
        requests: Vec::new(),
    });

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let mounted_turns: Vec<String> = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .filter(|k| k.starts_with("conv-turn-"))
        .collect();
    assert!(
        !mounted_turns.is_empty() && mounted_turns.len() < 45,
        "80-turn conversation should lazily mount far fewer than 80 turns, got {}",
        mounted_turns.len()
    );
    assert!(
        mounted_turns.iter().any(|k| k == "conv-turn-turn-80"),
        "stick_bottom thread must mount latest turn conv-turn-turn-80"
    );
    assert!(
        !mounted_turns.iter().any(|k| k == "conv-turn-turn-1"),
        "offscreen first turn conv-turn-turn-1 must stay unmounted while pinned at bottom"
    );

    // Scroll up and append a new turn -> scroll_anchor preserves reading position.
    let (sx, sy) = rt
        .find("page-conv-scroll-conv-long")
        .expect("conversation scroll viewport");
    for _ in 0..16 {
        rt.wheel(sx, sy, 260.0);
        rt.frame(1.0 / 60.0);
    }
    for _ in 0..20 {
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(
        rt.scroll_pinned("page-conv-scroll-conv-long"),
        Some(false),
        "wheeling up must unpin stick_bottom conversation viewport"
    );

    let anchor_key = rt
        .elements()
        .into_iter()
        .find(|e| {
            e.visible[3] > 0.0
                && e.key
                    .as_deref()
                    .is_some_and(|k| k.starts_with("conv-turn-"))
        })
        .and_then(|e| e.key)
        .expect("visible anchor turn after scrolling up");
    let before_y = rt.presented(&anchor_key).expect("anchor rect before").0[1];

    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-long".to_owned(),
            sequence: 161,
            turn: "turn-81".to_owned(),
            format: "text".to_owned(),
            body: json!("Question #81 appended while reading history."),
            created_at: "2026-12-08T21:31:00Z".to_owned(),
            role: "member".to_owned(),
            author: Some("operator".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        conv.turns.push(TurnView {
            id: "turn-81".to_owned(),
            conversation: "conv-long".to_owned(),
            member: AuthMember {
                id: 1,
                login: "operator".to_owned(),
            },
            message: 161,
            reply: "pending".to_owned(),
            queued_at: "2026-12-08T21:31:00Z".to_owned(),
            state: json!({ "_tag": "Running" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
    }
    rt.invalidate();
    for _ in 0..10 {
        rt.frame(1.0 / 60.0);
    }

    assert_eq!(
        rt.scroll_pinned("page-conv-scroll-conv-long"),
        Some(false),
        "appending a turn while scrolled up must keep viewport unpinned"
    );
    let after_y = rt.presented(&anchor_key).expect("anchor rect after").0[1];
    assert!(
        (before_y - after_y).abs() < 1.0,
        "scroll_anchor must keep visible turn `{anchor_key}` stable ({before_y} vs {after_y})"
    );
    assert_eq!(
        rt.paint_keep_mismatches(),
        0,
        "virtualized conversation thread must have 0 PaintKeep mismatches"
    );
}

#[test]
fn optimistic_pending_turn_with_interleaved_server_turn_bumps_version_and_renders_cleanly() {
    check_pending_turn(DeliveryOrder::PostFirst);
    check_pending_turn(DeliveryOrder::StreamFirst);
}

enum DeliveryOrder {
    PostFirst,
    StreamFirst,
}

fn check_pending_turn(order: DeliveryOrder) {
    use usine_rune_core::conversations::{PendingMessage, build_conversation_timeline};

    use super::conversation_feed_version;

    let mut messages = Vec::new();
    let mut turns = Vec::new();
    for i in 1..=2u64 {
        let prompt_seq = i * 2 - 1;
        let reply_seq = i * 2;
        let tid = format!("turn-{i}");
        messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-pending".to_owned(),
            sequence: prompt_seq,
            turn: tid.clone(),
            format: "text".to_owned(),
            body: json!(format!("Prompt #{i}")),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            role: "member".to_owned(),
            author: Some("operator".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-pending".to_owned(),
            sequence: reply_seq,
            turn: tid.clone(),
            format: "text".to_owned(),
            body: json!(format!("Reply #{i}")),
            created_at: "2026-12-08T21:00:05Z".to_owned(),
            role: "supervisor".to_owned(),
            author: Some("supervisor".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        turns.push(TurnView {
            id: tid,
            conversation: "conv-pending".to_owned(),
            member: AuthMember {
                id: 1,
                login: "operator".to_owned(),
            },
            message: prompt_seq,
            reply: reply_seq.to_string(),
            queued_at: "2026-12-08T21:00:00Z".to_owned(),
            state: json!({ "_tag": "Succeeded" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
    }

    let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-pending"), None);
    state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
    state.server.member_login = Some("operator".to_owned());
    state.route = Route::Conversations;
    state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    let pending = PendingMessage {
        body: "My in-flight optimistic message".to_owned(),
        author: "operator".to_owned(),
        created_at: "2026-12-08T21:01:00Z".to_owned(),
    };
    state
        .conversation_ui
        .posting_pending
        .insert("conv-pending".to_owned(), pending.clone());
    state.conversation_ui.selected_conversation_id = Some("conv-pending".to_owned());
    state.active_conversation = Some(ConversationView {
        conversation: ConversationRecord {
            id: "conv-pending".to_owned(),
            title: "Pending race test".to_owned(),
            scope: json!({ "_tag": "Instance" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
            place: Default::default(),
        },
        messages,
        turns,
        requests: Vec::new(),
    });

    let v_before = {
        let conv = state.active_conversation.as_ref().unwrap();
        let tl = build_conversation_timeline(conv, &[], Some("operator"), Some(&pending));
        assert_eq!(tl.last().unwrap().turn_id, "pending:5");
        conversation_feed_version(&state, conv, &tl, 0, true, false)
    };

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("conv-turn-pending_5").is_some(),
        "optimistic pending turn must mount initially"
    );

    // Before the POST completes, another server turn arrives (sequence 5 & 6), shifting the
    // optimistic tail key from `pending:5` to `pending:7` and replacing index 2 with `turn-3`.
    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-pending".to_owned(),
            sequence: 5,
            turn: "turn-3".to_owned(),
            format: "text".to_owned(),
            body: json!("Concurrent turn from another member"),
            created_at: "2026-12-08T21:00:50Z".to_owned(),
            role: "member".to_owned(),
            author: Some("teammate".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        conv.messages.push(ConversationMessageView {
            automatic: None,
            conversation: "conv-pending".to_owned(),
            sequence: 6,
            turn: "turn-3".to_owned(),
            format: "text".to_owned(),
            body: json!("Supervisor reply to teammate"),
            created_at: "2026-12-08T21:00:55Z".to_owned(),
            role: "supervisor".to_owned(),
            author: Some("supervisor".to_owned()),
            sources: Vec::new(),
            reports: None,
        });
        conv.turns.push(TurnView {
            id: "turn-3".to_owned(),
            conversation: "conv-pending".to_owned(),
            member: AuthMember {
                id: 2,
                login: "teammate".to_owned(),
            },
            message: 5,
            reply: "6".to_owned(),
            queued_at: "2026-12-08T21:00:50Z".to_owned(),
            state: json!({ "_tag": "Succeeded" }),
            notice: None,
            place: Default::default(),
            ran_on: None,
        });
    }

    let v_interleaved = {
        let conv = rt.state.active_conversation.as_ref().unwrap();
        let tl = build_conversation_timeline(conv, &[], Some("operator"), Some(&pending));
        assert_eq!(tl.last().unwrap().turn_id, "pending:7");
        conversation_feed_version(&rt.state, conv, &tl, 0, true, false)
    };
    assert_ne!(
        v_before, v_interleaved,
        "incoming server turn while pending is active must bump conversation_feed_version"
    );

    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("conv-turn-turn-3").is_some());
    assert!(rt.find("conv-turn-pending_7").is_some());
    assert_eq!(rt.paint_keep_mismatches(), 0);

    let mut loaded = rt.state.active_conversation.clone().unwrap();
    loaded.messages.push(ConversationMessageView {
        sequence: 7,
        turn: "turn-4".into(),
        body: json!(pending.body),
        ..loaded.messages[0].clone()
    });
    loaded.turns.push(TurnView {
        id: "turn-4".into(),
        message: 7,
        state: json!({"_tag":"Queued"}),
        ..loaded.turns[0].clone()
    });
    let posted = BackendEvent::ConversationMessagePosted {
        conversation_id: "conv-pending".into(),
        sequence: 7,
    };
    let loaded = BackendEvent::ConversationLoaded(loaded);
    rt.state.conversation_ui.selected_conversation_id = Some("conv-pending".into());
    match order {
        DeliveryOrder::PostFirst => {
            rt.update(|s, tx| s.apply_backend_event(posted, tx));
            rt.frame(1.0 / 60.0);
            assert!(rt.find("conv-turn-pending_7").is_some());
            rt.update(|s, tx| s.apply_backend_event(loaded, tx));
        }
        DeliveryOrder::StreamFirst => {
            rt.update(|s, tx| s.apply_backend_event(loaded, tx));
            rt.update(|s, tx| s.apply_backend_event(posted, tx));
        }
    }
    let v_settled = {
        let conv = rt.state.active_conversation.as_ref().unwrap();
        let tl = build_conversation_timeline(conv, &[], Some("operator"), None);
        conversation_feed_version(&rt.state, conv, &tl, 0, false, false)
    };
    assert_ne!(v_interleaved, v_settled);
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("conv-turn-pending_7").is_none());
    assert!(rt.find("conv-turn-pending_8").is_none());
    assert!(rt.find("conv-turn-turn-4").is_some());
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

#[test]
fn a_notice_that_arrives_alone_shows_above_the_prompt_of_its_turn() {
    let notice = "The supervisor started a new session. Earlier messages were sent again, without tool results.";
    // Only the panel keeps its rows between frames: a page builds them again for its commands.
    for prefix in ["page", "panel"] {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-restarted"), None);
        crate::ui::scenes::detail::scene_conversations(&mut state);
        if prefix == "panel" {
            state.route = Route::Overview;
            state.conversation_panel.open = true;
            state.conversation_panel.view = ConversationPanelView::Thread("conv-1".to_owned());
        }
        let mut rt = Runtime::new(state, view, (1360.0, 1400.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find(&format!("{prefix}-prompt-turn-2")).is_some());
        assert!(rt.find(&format!("{prefix}-turn-notice-turn-2")).is_none());

        let conversation = rt.state.active_conversation.as_mut().expect("conversation");
        conversation.turns.last_mut().expect("turn").notice = Some(Message {
            code: "conversation.session_restarted".to_owned(),
            message: notice.to_owned(),
            ..Message::default()
        });
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let (_, notice_y) = rt
            .find(&format!("{prefix}-turn-notice-turn-2"))
            .unwrap_or_else(|| panic!("no notice line in the {prefix}"));
        let (_, prompt_y) = rt
            .find(&format!("{prefix}-prompt-turn-2"))
            .expect("prompt of the turn");
        assert!(notice_y < prompt_y, "{notice_y} must be above {prompt_y}");
        assert!(rt.find(&format!("{prefix}-turn-notice-turn-1")).is_none());
        assert!(
            rt.elements()
                .into_iter()
                .any(|element| element.text.as_deref() == Some(notice))
        );
    }
}

/// An opaque red pixel.
const PNG_1X1: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0,
    0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

fn supervisor_runtime() -> (
    Runtime<AppState>,
    tokio::sync::mpsc::UnboundedReceiver<usine_rune_core::commands::AppCommand>,
) {
    use usine_rune_core::commands::ServerPhase;
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-supervisor"), Some(tx));
    state.route = Route::Conversations;
    state.server.phase = ServerPhase::Ready;
    state.server.member_login = Some("ada".into());
    state.session_can = Some(InstanceCan {
        converse: Can::allowed(),
        ..InstanceCan::default()
    });
    state.conversation_status = Some(serde_json::from_value(json!({"state":"ready"})).unwrap());
    state.conversation_ui.selected_conversation_id = Some("c".into());
    state.active_conversation = Some(serde_json::from_value(json!({
        "conversation":{"id":"c","title":"Investigation","scope":{"_tag":"Instance"},"createdBy":"ada","createdAt":"2026-01-01T00:00:00Z"},
        "messages":[{"conversation":"c","role":"member","turn":"t","author":"ada","sequence":2,
          "body":{"text":"My caption","attachments":[
            {"id":"image","name":"graph.png","mediaType":"image/png","size":PNG_1X1.len()},
            {"id":"file","name":"log.txt","mediaType":"text/plain","size":3}]},
          "format":"markdown","createdAt":"2026-01-01T00:00:00Z"}],
        "turns":[
          {"id":"previous","conversation":"c","message":1,"reply":"markdown","member":{"id":1,"login":"ada"},
           "queuedAt":"2026-01-01T00:00:00Z","state":{"_tag":"Succeeded","usage":{"totalTokens":150,"costUsd":0.25,
             "breakdown":{"input":100,"output":50,"cachedInput":13,"cacheWrite":5},"context":{"used":100,"window":400}}}},
          {"id":"t","conversation":"c","message":2,"reply":"markdown","member":{"id":1,"login":"ada"},
           "queuedAt":"2026-01-01T00:00:00Z","state":{"_tag":"Running"}}]
    })).unwrap());
    state.conversation_events.insert("c".into(), serde_json::from_value(json!([
        {"conversation":"c","turn":"t","sequence":1,"event":{"_tag":"ReasoningOutput","text":"Earlier note"}},
        {"conversation":"c","turn":"t","sequence":2,"event":{"_tag":"ToolStarted","callId":"a","tool":"task","input":{"item":22,"project":"sample"}}},
        {"conversation":"c","turn":"t","sequence":3,"event":{"_tag":"ReasoningOutput","text":"Checking the log"}}
    ])).unwrap());
    let mut rt = Runtime::new(state, view, (1400.0, 1024.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    (rt, rx)
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
}

#[test]
fn show_all_expands_a_long_permission_result_in_the_open_turn() {
    let result = format!("{}All labels reconciled.", "Checking labels\n".repeat(1000));
    let (mut rt, _rx) =
        crate::ui::tests_layout::mount_scene("conversations", (1360.0, 1800.0), |state| {
            let conversation = state.active_conversation.as_mut().unwrap();
            let request = conversation
                .requests
                .iter_mut()
                .find(|r| r.id == "perm-ran")
                .unwrap();
            request.state["result"] = json!(result);
        });
    rt.click("perm-result-toggle-perm-ran");
    let shows_full_result = |rt: &Runtime<AppState>| {
        rt.elements()
            .iter()
            .any(|el| el.text.as_deref() == Some(result.as_str()))
    };
    assert!(!shows_full_result(&rt));
    rt.click("tool-show-all-perm-res-perm-ran");
    assert!(shows_full_result(&rt));
}

/// Below the 180 seconds after which nextest stops a test.
const DECODE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// Rune decodes at most this many images at once.
const DECODERS: usize = 4;

/// Occupies every image decoder until the sender is dropped, so later decodes stay queued.
fn hold_image_decoders() -> (std::sync::mpsc::Sender<()>, Vec<rune::Image>) {
    let (release, held) = std::sync::mpsc::channel::<()>();
    let held = std::sync::Mutex::new(held);
    let (occupy, occupied) = std::sync::mpsc::channel();
    // A decoder calls the waker before it takes the next image.
    let cache = rune::ImageCache::new(std::sync::Arc::new(move || {
        occupy.send(()).ok();
        held.lock().unwrap().recv().ok();
    }));
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    let decoders = cores.min(DECODERS);
    let images = (0..decoders)
        .map(|i| cache.load(i.to_le_bytes().to_vec()))
        .collect();
    // The newest image goes first, so a later one stays queued only once no decoder is free.
    for _ in 0..decoders {
        occupied
            .recv_timeout(DECODE_TIMEOUT)
            .expect("the decoder should take an image");
    }
    (release, images)
}

#[test]
fn a_preview_decoded_after_its_turn_was_built_is_drawn_unstretched_on_the_next_frame() {
    let (mut rt, _rx) = supervisor_runtime();
    rt.poll = Some(crate::ui::live_clock::poll_live_timers);
    let (release, _images) = hold_image_decoders();
    let (wake, decoded) = std::sync::mpsc::channel();
    rt.update(|s, tx| {
        // The panel reuses an unchanged turn; the page builds every turn on each view.
        s.route = Route::Overview;
        s.conversation_panel.open = true;
        s.conversation_panel.view = ConversationPanelView::Thread("c".into());
        s.init_avatar_cache(rune::ImageCache::new(std::sync::Arc::new(move || {
            wake.send(()).ok();
        })));
        s.apply_backend_event(
            BackendEvent::AttachmentPreview {
                conversation_id: "c".into(),
                id: "image".into(),
                result: Ok(PNG_1X1.to_vec()),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    // Builds what `settle_all` left stale, so only the decode can build the view again.
    rt.frame(1.0 / 60.0);
    let shows_image = |rt: &Runtime<AppState>| {
        rt.elements().iter().any(|e| {
            e.key.as_deref() == Some("preview-image") && e.label.as_deref() == Some("graph.png")
        })
    };
    let preview = rt.state.conversation_ui.previews["image"].clone().unwrap();
    assert!(!preview.is_ready(), "the turn should be built first");
    assert!(!shows_image(&rt));

    drop(release);
    decoded
        .recv_timeout(DECODE_TIMEOUT)
        .expect("the preview should decode");
    assert_eq!(preview.size(), Some([1, 1]), "{:?}", preview.error());
    rt.frame(1.0 / 60.0);
    assert!(shows_image(&rt), "the decode should build the turn again");
    assert_preview_is_letterboxed(&mut rt);
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

/// Checks that the red square of [`PNG_1X1`] is centered in the wider preview box.
fn assert_preview_is_letterboxed(rt: &mut Runtime<AppState>) {
    let preview = rt.capture_subtree_pixels("preview-image").unwrap();
    let (w, h) = preview.size();
    let pixel = |x: u32, y: u32| {
        let i = ((y * w + x) * 4) as usize;
        preview.rgba()[i..i + 4].to_vec()
    };
    let red = [255, 0, 0, 255];
    assert_eq!(pixel(w / 2, h / 2), red);
    assert_ne!(pixel(0, h / 2), red, "the square image should not stretch");
}

#[test]
fn conversation_displays_attachments_live_reasoning_usage_and_server_unread_count() {
    let (mut rt, mut rx) = supervisor_runtime();
    let texts = |rt: &Runtime<AppState>| {
        rt.elements()
            .into_iter()
            .filter_map(|e| e.text)
            .collect::<Vec<_>>()
            .join(" ")
    };
    let labels = texts(&rt);
    for expected in [
        "My caption",
        "graph.png",
        "log.txt",
        "Checking the log",
        "Task sample#22",
        "150 tokens",
        "$0.25",
        "Last turn +150",
        "New line",
    ] {
        assert!(labels.contains(expected), "missing {expected} in {labels}");
    }
    assert!(rt.find("preview-image").is_some());
    assert!(rt.find("download-file").is_some());
    assert!(
        matches!(rx.try_recv(),Ok(AppCommand::DownloadAttachment {file, destination:None,..}) if file.id=="image")
    );
    let has_image = |rt: &Runtime<AppState>| {
        rt.elements().iter().any(|e| {
            e.key.as_deref() == Some("preview-image") && e.label.as_deref() == Some("graph.png")
        })
    };
    assert!(!has_image(&rt));
    let (wake, decoded) = std::sync::mpsc::channel();
    rt.update(|s, tx| {
        s.init_avatar_cache(rune::ImageCache::new(std::sync::Arc::new(move || {
            wake.send(()).ok();
        })));
        s.apply_backend_event(
            BackendEvent::AttachmentPreview {
                conversation_id: "c".into(),
                id: "image".into(),
                result: Ok(PNG_1X1.to_vec()),
            },
            tx,
        );
        // Rune can paint a stretched image when the decode finishes during the paint.
        decoded
            .recv_timeout(DECODE_TIMEOUT)
            .expect("the preview should decode");
        let preview = s.conversation_ui.previews["image"].as_ref().unwrap();
        assert_eq!(preview.size(), Some([1, 1]), "{:?}", preview.error());
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(has_image(&rt));
    assert_preview_is_letterboxed(&mut rt);
    click(&mut rt, "download-file");
    let path = PathBuf::from("/tmp/chosen-name.txt");
    rt.resolve_file_dialog(Some(path.clone())).unwrap();
    rt.frame(1.0 / 60.0);
    assert!(matches!(rx.try_recv(), Ok(AppCommand::DownloadAttachment {
        file, destination: Some(to), ..
    }) if file.id == "file" && to == path));
    let burst = rt
        .elements()
        .into_iter()
        .filter_map(|e| e.key)
        .find(|k| k.starts_with("burst-toggle-"))
        .unwrap();
    click(&mut rt, &burst);
    assert!(texts(&rt).contains("Earlier note"));
    let (x, y) = rt.find("conversation-usage").unwrap();
    rt.pointer_move(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    let elements = rt.elements();
    let mut lit = elements.iter().filter(|e| e.hover > 0.0);
    assert!(lit.any(|e| e.key.as_deref() == Some("conversation-usage")));
    check_light(&rt, &elements, "the usage of a conversation");
    click(&mut rt, "conversation-usage");
    assert!(texts(&rt).contains("Cached input"));
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::UnreadConversationsLoaded(9), tx));
    rt.frame(1.0 / 60.0);
    let badges = rt
        .elements()
        .into_iter()
        .filter(|e| e.text.as_deref() == Some("9"))
        .count();
    assert_eq!(badges, 1, "the toolbar should show the server count");
    rt.update(|s, tx| s.apply_backend_event(BackendEvent::UnreadConversationsLoaded(0), tx));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert!(!rt.elements().iter().any(|e| e.text.as_deref() == Some("9")));
    assert_eq!(rt.paint_keep_mismatches(), 0);
}

fn report_context(rt: &mut Runtime<AppState>, context: serde_json::Value) {
    rt.update(|s, _| {
        let conversation = s.active_conversation.as_mut().unwrap();
        conversation.turns[0].state["usage"]["context"] = context;
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// The bounds of the only element that `is_it` finds, as left, top, width, and height.
fn bounds(rt: &Runtime<AppState>, is_it: impl Fn(&rune::ElementInfo) -> bool) -> [f32; 4] {
    let found: Vec<_> = rt.elements().into_iter().filter(|e| is_it(e)).collect();
    assert_eq!(found.len(), 1);
    found[0].rect
}

#[test]
fn the_context_ring_joins_the_end_of_the_line_of_keys_without_moving_the_composer() {
    for (size, in_panel) in [
        ((1360.0, 860.0), false),
        ((960.0, 620.0), false),
        ((960.0, 620.0), true),
    ] {
        let (mut rt, _rx) = supervisor_runtime();
        rt.set_viewport(size, 1.0);
        if in_panel {
            rt.update(|s, _| {
                s.route = Route::Overview;
                s.conversation_panel.open = true;
                s.conversation_panel.view = ConversationPanelView::Thread("c".into());
            });
        }
        report_context(&mut rt, json!(null));
        assert!(rt.find("conversation-context").is_none());
        let input = if in_panel {
            "panel-conv-composer-input"
        } else {
            "conv-composer-input"
        };
        let layout = |rt: &Runtime<AppState>| {
            let legend = |word: &str| {
                bounds(rt, |e| {
                    e.label.as_ref().is_some_and(|l| l.starts_with(word))
                })
            };
            [
                bounds(rt, |e| e.key.as_deref() == Some(input)),
                legend("Send "),
                legend("New line "),
            ]
        };
        let before = layout(&rt);
        report_context(&mut rt, json!({"used": 100, "window": 400}));
        assert_eq!(layout(&rt), before, "{size:?}, panel: {in_panel}");

        let [field, _, new_line] = before;
        let ring = bounds(&rt, |e| e.key.as_deref() == Some("conversation-context"));
        let middle = |[_, y, _, h]: [f32; 4]| y + h / 2.0;
        assert_eq!(ring[3], 18.0, "the ring should be as high as a keycap");
        assert!((middle(ring) - middle(new_line)).abs() < 1.0);
        assert!((ring[0] + ring[2] - field[0] - field[2]).abs() < 1.0);
        assert_eq!(rt.paint_keep_mismatches(), 0);
    }
}

/// Whether the ring has the accent color at `turn`, a part of the circle clockwise from the top.
fn ring_is_filled_at(rt: &mut Runtime<AppState>, turn: f32) -> bool {
    let [accent, track] = [rt.state.theme.colors.accent, rt.state.theme.colors.surface]
        .map(|color| color.premul_srgb(1.0));
    let pixels = rt.capture_subtree_pixels("conversation-context").unwrap();
    let (width, _) = pixels.size();
    let center = width as f32 / 2.0;
    // The ring is 18 points wide, and the middle of its line is 7.75 points from the center.
    let radius = width as f32 * 7.75 / 18.0;
    let (sin, cos) = (turn * std::f32::consts::TAU).sin_cos();
    let [x, y] = [center + radius * sin, center - radius * cos].map(|at| at as u32);
    let i = ((y * width + x) * 4) as usize;
    let drawn = &pixels.rgba()[i..i + 3];
    let distance = |color: [f32; 4]| -> f32 {
        let channels = drawn.iter().zip(color);
        channels
            .map(|(a, b)| (f32::from(*a) / 255.0 - b).abs())
            .sum()
    };
    distance(accent) < distance(track)
}

/// The value, the least, the most, and the step of the context ring, as a screen reader gets them.
fn ring_range(rt: &Runtime<AppState>) -> Vec<Option<f64>> {
    let node = accessibility_node(rt, "conversation-context");
    let range = node["range"].as_array().expect("a range");
    range.iter().map(|part| part.as_f64()).collect()
}

#[test]
fn the_context_ring_fills_clockwise_with_the_used_share_up_to_the_whole_ring() {
    let (mut rt, _rx) = supervisor_runtime();
    rt.set_viewport((1360.0, 860.0), 4.0);
    for (used, share, eighths) in [
        (0, 0.0, 0),
        (128, 0.25, 2),
        (384, 0.75, 6),
        (512, 1.0, 8),
        (768, 1.0, 8),
    ] {
        report_context(&mut rt, json!({"used": used, "window": 512}));
        let filled: [bool; 8] =
            std::array::from_fn(|eighth| ring_is_filled_at(&mut rt, (eighth as f32 + 0.5) / 8.0));
        let expected = std::array::from_fn(|eighth| eighth < eighths);
        assert_eq!(filled, expected, "{used} of 512");
        let range = [Some(share), Some(0.0), Some(1.0), None];
        assert_eq!(ring_range(&rt), range, "{used} of 512");
    }

    // The ring draws at least 2% of a used window, and says the share as it is.
    report_context(&mut rt, json!({"used": 1, "window": 512}));
    assert!(ring_is_filled_at(&mut rt, 0.01));
    assert!(!ring_is_filled_at(&mut rt, 0.04));
    let range = [Some(1.0 / 512.0), Some(0.0), Some(1.0), None];
    assert_eq!(ring_range(&rt), range);

    report_context(&mut rt, json!({"used": 10, "window": 0}));
    assert!(rt.find("conversation-context").is_none());
}

#[test]
fn the_context_ring_has_a_name_and_says_its_tokens_on_hover_and_keyboard_focus() {
    let (mut rt, _rx) = supervisor_runtime();
    report_context(&mut rt, json!({"used": 12_345, "window": 200_000}));
    let detail = "12,345 of 200,000 tokens in the context window";
    let node = accessibility_node(&rt, "conversation-context");
    assert_eq!(node["name"], "Context window");
    assert_eq!(node["value"], detail);

    let tooltip = |rt: &Runtime<AppState>| rt.help_tooltip().map(|(text, _)| text.to_owned());
    let (x, y) = rt.find("conversation-context").unwrap();
    rt.pointer_move(x, y);
    rt.frame(1.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(tooltip(&rt).as_deref(), Some(detail));
    click(&mut rt, "conversation-context");
    assert_eq!(rt.presented_focus_key(), None, "a click should not focus");
    rt.pointer_move(1.0, 1.0);
    rt.frame(1.0);
    assert_eq!(tooltip(&rt), None);

    let tab_to_ring = |rt: &mut Runtime<AppState>| {
        for _ in 0..100 {
            if rt.presented_focus_key() != Some("conversation-context") {
                rt.key(rune::KeyEvent::from(rune::Key::Tab));
                rt.frame(1.0 / 60.0);
            }
        }
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.presented_focus_key(), Some("conversation-context"));
        assert_eq!(tooltip(rt).as_deref(), Some(detail));
    };
    tab_to_ring(&mut rt);
    rt.key(rune::KeyEvent::from(rune::Key::Tab));
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(tooltip(&rt), None);

    // A click beside a dialog closes it and gives the focus back to the ring, without the tooltip.
    tab_to_ring(&mut rt);
    rt.update(|s, _| s.updates_modal_open = true);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.pointer_move(5.0, 800.0);
    rt.pointer_down(5.0, 800.0);
    rt.pointer_up(5.0, 800.0);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0);
    assert!(!rt.state.updates_modal_open);
    assert_eq!(rt.presented_focus_key(), Some("conversation-context"));
    assert_eq!(tooltip(&rt), None);
}

#[test]
fn conversation_pasted_files_can_be_removed_and_sent_without_a_caption_during_a_turn() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    click(&mut rt, "conv-composer-input");
    rt.paste_content(rune::ClipboardContent::new("").with_files([PathBuf::from("/tmp/log.txt")]));
    rt.frame(1.0 / 60.0);
    let AppCommand::ReadAttachments { request, .. } = rx.try_recv().unwrap() else {
        panic!("paste did not request files")
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::AttachmentsRead {
                request,
                result: Uploads::new(vec![AttachmentUpload {
                    name: "log.txt".into(),
                    media_type: "text/plain".into(),
                    data: b"log".to_vec().into(),
                }])
                .map_err(str::to_owned),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    click(&mut rt, "remove-file-0");
    assert!(rt.find("conv-stop-btn").is_some());
    click(&mut rt, "conv-composer-input");
    rt.paste_content(
        rune::ClipboardContent::new("")
            .with_image(rune::ClipboardImage::from_png(PNG_1X1).unwrap()),
    );
    rt.frame(1.0 / 60.0);
    click(&mut rt, "conv-send-btn");
    let AppCommand::SendConversationMessage { uploads, body, .. } = rx.try_recv().unwrap() else {
        panic!("expected message")
    };
    assert_eq!(&*uploads[0].data, PNG_1X1);
    assert!(body.is_empty());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConversationPostFailed {
                conversation_id: "c".into(),
                message: "Quota reached".into(),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("remove-file-0").is_some());
    click(&mut rt, "conv-send-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SendConversationMessage { uploads, .. }) if uploads.len() == 1)
    );
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConversationMessagePosted {
                sequence: 10,
                conversation_id: "c".into(),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("remove-file-0").is_none());
    assert!(rt.find("conv-stop-btn").is_some());
}

#[test]
fn conversation_picker_keeps_a_new_attachment_out_of_other_threads() {
    let (mut rt, mut rx) = supervisor_runtime();
    rt.update(|state, _| state.start_new_conversation_view(false));
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}
    click(&mut rt, "attach-files");
    let path = PathBuf::from("/tmp/picked.txt");
    rt.resolve_file_dialog_files(Some(vec![path.clone()]))
        .unwrap();
    rt.frame(1.0 / 60.0);
    let AppCommand::ReadAttachments { request, paths } = rx.try_recv().unwrap() else {
        panic!("picker did not request files")
    };
    assert_eq!(paths, [path]);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::AttachmentsRead {
                request,
                result: Uploads::new(vec![AttachmentUpload {
                    name: "picked.txt".into(),
                    media_type: "text/plain".into(),
                    data: b"log".to_vec().into(),
                }])
                .map_err(str::to_owned),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    click(&mut rt, "conv-new-send");
    let AppCommand::CreateConversation { uploads, .. } = rx.try_recv().unwrap() else {
        panic!("expected new conversation")
    };
    assert_eq!(uploads[0].name, "picked.txt");
    rt.update(|state, _| state.open_conversation_thread("c".into(), false));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("conv-stop-btn").is_some());
    assert!(rt.find("remove-file-0").is_none());
}

#[test]
fn window_focus_refreshes_the_inbox_only_on_activation() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    rt.update(|s, tx| s.on_window_focus(false, tx));
    assert!(rx.try_recv().is_err());
    rt.update(|s, tx| s.on_window_focus(true, tx));
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::RefreshConversations)
    ));
}

#[test]
fn running_turn_hides_unclosed_markdown_delimiters_in_the_latest_text_step() {
    let (mut rt, _rx) = supervisor_runtime();
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConversationEventsLoaded {
                conversation_id: "c".into(),
                events: serde_json::from_value(json!([{
                    "conversation":"c","turn":"t","sequence":4,
                    "event":{"_tag":"TextOutput","text":"Checking **status"}
                }]))
                .unwrap(),
                next: 5,
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some("Checking status"))
    );
}

#[test]
fn spreadsheet_paste_keeps_cell_text_instead_of_attaching_the_rendered_image() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    click(&mut rt, "conv-composer-input");
    let cells = "Run\tTokens\nr-1\t1200";
    rt.paste_content(
        rune::ClipboardContent::new(cells)
            .with_image(rune::ClipboardImage::from_png(PNG_1X1).unwrap()),
    );
    rt.frame(1.0 / 60.0);
    click(&mut rt, "conv-send-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SendConversationMessage { uploads, body, .. })
        if uploads.is_empty() && body == cells)
    );
}

#[test]
fn browser_image_paste_sends_the_bitmap_even_with_html_markup() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    click(&mut rt, "conv-composer-input");
    rt.paste_content(
        rune::ClipboardContent::new("")
            .with_html(r#"<img src="https://example.com/graph.png">"#)
            .with_image(rune::ClipboardImage::from_png(PNG_1X1).unwrap()),
    );
    rt.frame(1.0 / 60.0);
    assert!(rt.find("remove-file-0").is_some());
    click(&mut rt, "conv-send-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SendConversationMessage { uploads, body, .. })
        if body.is_empty() && uploads.len() == 1 && &*uploads[0].data == PNG_1X1)
    );
}

#[test]
fn composer_rejects_a_ninth_file_before_reading_it_and_keeps_the_first_eight() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    click(&mut rt, "conv-composer-input");
    for _ in 0..8 {
        rt.paste_content(
            rune::ClipboardContent::new("")
                .with_image(rune::ClipboardImage::from_png(PNG_1X1).unwrap()),
        );
        rt.frame(1.0 / 60.0);
    }
    assert!(rt.find("remove-file-7").is_some());
    rt.paste_content(rune::ClipboardContent::new("").with_files([PathBuf::from("extra.txt")]));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some(ATTACHMENT_LIMIT))
    );
    click(&mut rt, "conv-send-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SendConversationMessage { uploads, .. })
        if uploads.len() == 8)
    );
}

#[test]
fn composer_rejects_a_paste_over_the_combined_byte_limit_without_losing_the_first_file() {
    let (mut rt, mut rx) = supervisor_runtime();
    while rx.try_recv().is_ok() {}
    click(&mut rt, "conv-composer-input");
    rt.paste_content(rune::ClipboardContent::new("").with_files([PathBuf::from("full.txt")]));
    rt.frame(1.0 / 60.0);
    let AppCommand::ReadAttachments { request, .. } = rx.try_recv().unwrap() else {
        panic!("paste did not request files")
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::AttachmentsRead {
                request,
                result: Uploads::new(vec![AttachmentUpload {
                    name: "full.txt".into(),
                    media_type: "text/plain".into(),
                    data: vec![1; MAX_ATTACHMENT_BYTES].into(),
                }])
                .map_err(str::to_owned),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    rt.paste_content(
        rune::ClipboardContent::new("")
            .with_image(rune::ClipboardImage::from_png(PNG_1X1).unwrap()),
    );
    rt.frame(1.0 / 60.0);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.text.as_deref() == Some(ATTACHMENT_LIMIT))
    );
    click(&mut rt, "conv-send-btn");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::SendConversationMessage { uploads, .. })
        if uploads.len() == 1 && uploads[0].name == "full.txt")
    );
}

#[test]
fn a_turn_that_waits_for_a_computer_says_so_and_can_be_canceled() {
    let (mut rt, mut commands) =
        crate::ui::tests::build_scene_runtime("conversations-waiting-computer");
    let shown = |rt: &Runtime<AppState>| {
        rt.elements()
            .into_iter()
            .filter(|el| el.text.as_deref() == Some("Waiting for MacBook Pro to connect."))
            .count()
    };
    assert_eq!(shown(&rt), 1, "the thread says it under the turn");

    rt.click("turn-cancel-turn-2");
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let canceled = std::iter::from_fn(|| commands.try_recv().ok()).any(|command| {
        matches!(
            command,
            AppCommand::CancelConversationTurn { conversation_id, turn_id }
                if conversation_id == "conv-1" && turn_id == "turn-2"
        )
    });
    assert!(canceled);

    rt.update(|state, _| {
        state.route = Route::Overview;
        state.conversation_panel.open = true;
        state.conversation_panel.view = ConversationPanelView::Inbox;
    });
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    assert_eq!(shown(&rt), 1, "the inbox says it on the conversation's row");
}

/// Catches a message that was built once and still shows the old title or state of a task it names.
#[test]
fn a_kept_message_follows_the_tasks_it_names() {
    let (mut rt, _rx) = mount_scene("conversations", (1360.0, 860.0), |_| {});
    rt.update(|state, tx| {
        let mut project = state.projects_full["core"].clone();
        let lanes = project.board.lanes.iter_mut();
        let mut tasks = lanes.flat_map(|lane| match lane {
            BoardLaneView::WritableBoardLane { items, .. }
            | BoardLaneView::ReadOnlyBoardLane { items, .. } => items,
        });
        let task = tasks.find(|task| task.number == 142).expect("task");
        for title in task.items.iter_mut().map(|item| &mut item.title) {
            "Renamed on GitHub".clone_into(title);
        }
        state.apply_backend_event(BackendEvent::ProjectFullLoaded(project), tx);
    });
    rt.frame(1.0 / 60.0);
    let elements = rt.elements();
    let mut chips = elements.iter().filter(|el| el.path.contains("/ref-task-"));
    assert!(chips.any(|el| el.text.as_deref() == Some("Renamed on GitHub")));
}
