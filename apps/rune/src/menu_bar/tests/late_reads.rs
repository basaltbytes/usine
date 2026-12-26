//! The menu while reads from before and after an approval arrive.

use usine_rune_core::api::types::{
    Can, DeskView, FactoryOverview, StallReasonView, StalledItemView,
};

use super::*;

/// Catches an approved entry that an old read of Overview brings back, and a second approval for
/// it. The runtime sends such a read without its entries, and the read after the approval can fail.
#[test]
fn an_approved_entry_stays_gone_until_a_read_from_after_the_approval() {
    let needs = || [9, 12].map(|number| approval(number, true));
    let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        set_needs(state, needs());
        state.assume_menu_bar(Some(true));
    });
    assert_eq!(close(&mut rt), CloseResponse::Defer);
    let mut old: FactoryOverview = rt.state.overview.clone().expect("overview");
    let late = needs().into_iter().chain([approval(17, true)]);
    old.set_attention(late.map(NeedView::from_raw).collect(), Vec::new());

    approvals(&mut sent);
    let (approve, ..) = approve_item(&rt.state, 12);
    pick(&mut rt, &approve);
    let approval_sent = sent_approval(&mut sent, "run-12");
    for event in [
        answered(&approval_sent, None),
        BackendEvent::OverviewLoadedWithoutAttention(old),
        BackendEvent::AttentionLoadFailed("Unavailable".to_owned()),
    ] {
        let case = format!("{event:?}");
        rt.update(|s, tx| s.apply_backend_event(event, tx));
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let count = rt.state.menu_bar.icon.as_ref().expect("icon").look().count;
        assert_eq!(count, 1, "{case}");
        pick(&mut rt, &approve);
        assert!(approvals(&mut sent).is_empty(), "{case}");
    }

    let fresh = BackendEvent::AttentionLoaded {
        needs_you: [9, 17]
            .map(|number| NeedView::from_raw(approval(number, true)))
            .into(),
        dismissed_needs: Vec::new(),
    };
    rt.update(|s, tx| s.apply_backend_event(fresh, tx));
    assert!(approve_item(&rt.state, 17).2);
}

/// Catches an approval that the button of the hidden window still sends after its entry was
/// dismissed, removed, denied, or approved, because the window wasn't drawn since.
#[test]
fn a_menu_opened_before_a_read_approves_only_what_the_read_still_offers() {
    type Change = fn(&mut AppState, &mut Sent, &mut rune::Tx);
    fn read(s: &mut AppState, tx: &mut rune::Tx, active: &[Value], dismissed: &[Value]) {
        let needs = |needs: &[Value]| needs.iter().cloned().map(NeedView::from_raw).collect();
        let loaded = BackendEvent::AttentionLoaded {
            needs_you: needs(active),
            dismissed_needs: needs(dismissed),
        };
        s.apply_backend_event(loaded, tx);
    }
    let changes: [(&str, Change, &[&str]); 5] = [
        (
            "unchanged",
            |s, _, tx| read(s, tx, &[approval(9, true), approval(12, true)], &[]),
            &["run-9"],
        ),
        (
            "dismissed",
            |s, _, tx| read(s, tx, &[approval(12, true)], &[approval(9, true)]),
            &[],
        ),
        (
            "removed",
            |s, _, tx| read(s, tx, &[approval(12, true)], &[]),
            &[],
        ),
        (
            "denied",
            |s, _, tx| read(s, tx, &[approval(9, false), approval(12, true)], &[]),
            &[],
        ),
        (
            "approved",
            |s, sent, tx| {
                s.on_tray_event(TrayEvent::Menu("need.approve:need-9".to_owned()), tx);
                let approval = sent_approval(sent, "run-9");
                s.apply_backend_event(answered(&approval, None), tx);
            },
            &[],
        ),
    ];
    for (case, change, expected) in changes {
        let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            set_needs(state, [approval(9, true), approval(12, true)]);
            state.assume_menu_bar(Some(true));
        });
        assert_eq!(close(&mut rt), CloseResponse::Defer);
        approvals(&mut sent);
        let (approve, _, enabled) = approve_item(&rt.state, 9);
        assert!(enabled, "{case}");
        // One update draws nothing in between, as in a window that no one sees.
        rt.update(|s, tx| {
            change(s, &mut sent, tx);
            for _ in 0..2 {
                s.on_tray_event(TrayEvent::Menu(approve.clone()), tx);
            }
        });
        assert_eq!(approvals(&mut sent), expected, "{case}");
        assert!(rt.state.menu_bar.window_hidden, "{case}");
        assert!(approve_item(&rt.state, 12).2, "{case}");
    }
}

/// Catches an entry approved from the stalled items before the first Overview that the menu offers
/// again, one that a read from before the first Overview loses, and a menu that says nothing runs
/// while the app has no list.
#[test]
fn an_approval_before_the_first_overview_is_sent_once_and_keeps_the_other_entries() {
    let attention = |numbers: &[u64]| BackendEvent::AttentionLoaded {
        needs_you: numbers
            .iter()
            .map(|number| NeedView::from_raw(approval(*number, true)))
            .collect(),
        dismissed_needs: Vec::new(),
    };
    // The first operation of the app has this number.
    let finished = || BackendEvent::OperationResult {
        request_id: 1,
        operation: "usine.approve".to_owned(),
        label: "Approve".to_owned(),
        result: Ok(Message::default()),
    };
    let failed = || BackendEvent::AttentionLoadFailed("Unavailable".to_owned());
    // The runtime takes the entries out of the old Overview.
    let overview = || {
        let ready = json!({ "_tag": "Ready" });
        BackendEvent::OverviewLoadedWithoutAttention(
            serde_json::from_value(ready).expect("overview"),
        )
    };
    let need = NeedView::from_raw(approval(12, true));
    let approve_run_12 = need.actions().remove(0);
    for events in [
        vec![finished(), attention(&[9]), overview()],
        vec![finished(), overview(), attention(&[9])],
        vec![finished(), failed(), overview(), attention(&[9])],
        vec![finished(), overview(), failed(), attention(&[9])],
        vec![attention(&[9, 12]), finished(), overview(), failed()],
    ] {
        let (mut rt, mut sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            state.overview = None;
            let mut run = state.desk.running[0].run.clone();
            run.id = "run-12".to_owned();
            run.can.approve = Can::allowed();
            let desk = DeskView {
                not_moving: vec![StalledItemView {
                    repository: run.repository.clone(),
                    loop_name: run.loop_name.clone(),
                    item: state.desk.running[0].item.clone().expect("item"),
                    reason: StallReasonView::AwaitingApproval { run },
                    action: Some(approve_run_12.clone()),
                }],
                ..DeskView::default()
            };
            let desk = BackendEvent::DeskLoaded(desk);
            state.apply_backend_event(desk, &mut rune::Tx::at(0.0));
            state.assume_menu_bar(Some(true));
        });
        approvals(&mut sent);
        rt.click("row-stall-action-acme/core#142-core/implement");
        assert_eq!(approvals(&mut sent), ["run-12"]);
        assert_eq!(close(&mut rt), CloseResponse::Defer);

        let mut order = Vec::new();
        for event in events {
            order.push(format!("{event:?}"));
            rt.update(|s, tx| s.apply_backend_event(event, tx));
            pick(&mut rt, "need.approve:need-12");
            assert!(approvals(&mut sent).is_empty(), "{order:#?}");
            if rt.state.needs_you_total() == 0 {
                let note = "- Nothing running".to_owned();
                assert!(!lines(&rt.state).contains(&note), "{order:#?}");
            }
        }
        let count = rt.state.menu_bar.icon.as_ref().expect("icon").look().count;
        assert_eq!(count, 1, "{order:#?}");
        assert!(approve_item(&rt.state, 9).2, "{order:#?}");
    }
}
