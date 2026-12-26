use std::path::PathBuf;

use rune::Runtime;
use usine_rune_core::api::types::{
    AttachmentUpload, BrainSpec, ConversationStatusView, Effort, HarnessReport, PlaceChoice,
    Uploads,
};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin, LinkState};

use super::{click, collect_text, sample_detail, setup_drawer_runtime};
use crate::state::AppState;
use crate::ui::scenes::computers::{claude, on_remote, without_supervisor};

#[test]
fn drawer_steer_hides_without_conversations_and_sends_anchored_conversation_when_ready() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));

    // Initially conversation_status is None -> shows_conversations() is false -> Steer hidden.
    assert!(!rt.state.shows_conversations());
    assert!(
        rt.find("run-drawer-steer-footer").is_none(),
        "Steer composer must stay hidden when !shows_conversations()"
    );

    // Supervisor ready with a refusal -> still hidden.
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: Some("Read-only member".to_owned()),
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("run-drawer-steer-footer").is_none(),
        "Steer composer must hide when supervisor reports a refusal"
    );

    // Clear refusal -> Steer appears.
    rt.state.conversation_status.as_mut().unwrap().refusal = None;
    rt.state.run_drawer.as_mut().unwrap().steer_input =
        rune::TextEdit::new("Why did the test step stall?");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("run-drawer-steer-footer").is_some(),
        "Steer composer should appear when supervisor is ready"
    );

    // The footer is the drawer's only filled child. It must lay out inside the drawer's 1 pt
    // border, or its fill paints over the border on the left, right and bottom.
    let rect_of = |key: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .map(|e| e.rect)
            .unwrap_or_else(|| panic!("element `{key}`"))
    };
    let card = rect_of("run-drawer");
    let footer = rect_of("run-drawer-steer-footer");
    assert!(footer[0] >= card[0] + 1.0, "footer covers the left border");
    assert!(
        footer[0] + footer[2] <= card[0] + card[2] - 1.0,
        "footer covers the right border"
    );
    assert!(
        footer[1] + footer[3] <= card[1] + card[3] - 1.0,
        "footer covers the bottom border"
    );

    assert!(collect_text(&rt).iter().any(|t| t == "New line"));
    assert!(rt.find("attach-files").is_some());
    let at = rt.find("run-drawer-steer-input").unwrap();
    rt.drop_files(vec![PathBuf::from("/tmp/trace.txt")], Some(at));
    rt.frame(1.0 / 60.0);
    let AppCommand::ReadAttachments { request, .. } = rx.try_recv().unwrap() else {
        panic!("expected dropped trace file")
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            usine_rune_core::commands::BackendEvent::AttachmentsRead {
                request,
                result: Uploads::new(vec![AttachmentUpload {
                    name: "trace.txt".into(),
                    media_type: "text/plain".into(),
                    data: b"trace".to_vec().into(),
                }])
                .map_err(str::to_owned),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("remove-file-0").is_some());
    click(&mut rt, "run-drawer-steer-send");
    let cmd = rx
        .try_recv()
        .expect("CreateConversation dispatched from Steer");
    assert!(
        matches!(
            cmd,
            AppCommand::CreateConversation {
                project: Some(ref proj),
                title: Some(ref title),
                anchor: Some(ref anchor),
                ref body,
                origin: ConversationCreateOrigin::RunDrawer,
                ref uploads,
                place: _,
            } if proj == "core"
                && uploads[0].name == "trace.txt"
                && title == "core/implement run on #142"
                && anchor.kind == "run"
                && anchor.reference == "run-steer"
                && body.contains("About the core/implement run run-steer on acme/core:")
                && body.contains("Why did the test step stall?")
        ),
        "Steer must send anchored project CreateConversation with preamble + draft"
    );
}

/// Catches a draft beside a run that can't be sent, without a word about what it waits for.
#[test]
fn a_message_from_a_run_says_that_it_waits_for_the_first_connection() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));
    on_remote(&mut rt.state, true, vec![claude()]);
    rt.state.computers.listed.clear();
    rt.state.computers.this.link = LinkState::Starting;
    rt.state.run_drawer.as_mut().expect("a drawer").steer_input = rune::TextEdit::new("Why?");
    let frame = |rt: &mut Runtime<AppState>| {
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    };
    frame(&mut rt);
    let notice = "You can send once this computer connects to the instance.";
    let shown = |rt: &Runtime<AppState>| collect_text(rt).iter().any(|text| text == notice);
    assert!(shown(&rt));
    click(&mut rt, "run-drawer-steer-send");
    let sent = std::iter::from_fn(|| rx.try_recv().ok())
        .any(|command| matches!(command, AppCommand::CreateConversation { .. }));
    assert!(!sent);

    rt.state.computers.this.link = LinkState::Connected;
    frame(&mut rt);
    assert!(!shown(&rt));
}

/// Catches a message from a run that goes to an instance without a supervisor, or that a member
/// can't send, although their computer takes it.
#[test]
fn a_message_from_a_run_goes_to_the_only_place_that_runs_it() {
    let mounted = |enabled: bool, reports: Vec<HarnessReport>| {
        let (mut rt, rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));
        on_remote(&mut rt.state, enabled, reports);
        rt.state
            .computers
            .listed
            .retain(|computer| computer.id != "studio");
        without_supervisor(&mut rt.state);
        rt.state.run_drawer.as_mut().expect("a drawer").steer_input = rune::TextEdit::new("Why?");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    };
    let (mut rt, mut rx) = mounted(true, vec![claude()]);
    click(&mut rt, "run-drawer-steer-send");
    let place = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|command| match command {
        AppCommand::CreateConversation { place, .. } => Some(place),
        _ => None,
    });
    let laptop = PlaceChoice::Computer {
        computer: "laptop".to_owned(),
        brain: BrainSpec {
            harness: "claude".to_owned(),
            model: "claude-opus-5-6".to_owned(),
            effort: Effort::default(),
        },
    };
    assert_eq!(place, Some(Some(laptop)));

    let (rt, _rx) = mounted(false, Vec::new());
    assert!(rt.find("run-drawer-steer-footer").is_none(), "no place");
}
