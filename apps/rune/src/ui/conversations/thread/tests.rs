#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::path::PathBuf;

use rune::{Env, Runtime};
use serde_json::json;
use usine_rune_core::api::types::{
    AuthMember, ConversationMessageView, ConversationRecord, ConversationStatusView,
    ConversationView, TurnView,
};

use super::short_anchor_reference;
use crate::state::{AppState, Route};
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
    state.active_conversation = Some(ConversationView {
        conversation: ConversationRecord {
            id: "conv-long".to_owned(),
            title: "Long supervisor session".to_owned(),
            scope: json!({ "_tag": "Instance" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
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
                && e.key.as_deref().is_some_and(|k| k.starts_with("conv-turn-"))
        })
        .and_then(|e| e.key)
        .expect("visible anchor turn after scrolling up");
    let before_y = rt.presented(&anchor_key).expect("anchor rect before").0[1];

    if let Some(conv) = rt.state.active_conversation.as_mut() {
        conv.messages.push(ConversationMessageView {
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
    use usine_rune_core::conversations::{PendingMessage, build_conversation_timeline};

    use super::conversation_feed_version;

    let mut messages = Vec::new();
    let mut turns = Vec::new();
    for i in 1..=2u64 {
        let prompt_seq = i * 2 - 1;
        let reply_seq = i * 2;
        let tid = format!("turn-{i}");
        messages.push(ConversationMessageView {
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
    state.active_conversation = Some(ConversationView {
        conversation: ConversationRecord {
            id: "conv-pending".to_owned(),
            title: "Pending race test".to_owned(),
            scope: json!({ "_tag": "Instance" }),
            anchor: None,
            created_by: "operator".to_owned(),
            created_at: "2026-12-08T21:00:00Z".to_owned(),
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

    // POST finishes and pending clears -> feed_version bumps again and append-only resumes.
    rt.state.conversation_ui.posting_pending.remove("conv-pending");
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
    assert_eq!(rt.paint_keep_mismatches(), 0);
}
