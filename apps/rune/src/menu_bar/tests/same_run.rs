//! Approvals of one run from the menu and from the places of the window that show the run.

use usine_rune_core::api::types::{BoardLaneView, Can};

use super::*;

/// The places that show run 142, and the controls that approve it there.
const PLACES: [(&str, &[&str]); 3] = [
    ("run-approval", &["run-page-action-approve"]),
    ("run-drawer", &["run-drawer-action-approve"]),
    (
        "board",
        &["card-menu-btn-acme/core#142", "card-menu-approve"],
    ),
];

fn mount(scene: &str) -> (Runtime<AppState>, Sent) {
    mount_scene(scene, (1360.0, 860.0), |state| {
        set_needs(state, [approval(9, true), approval(142, true)]);
        if let Some(detail) = state
            .active_run
            .as_mut()
            .and_then(|run| run.detail.as_mut())
        {
            detail.run.can.approve = Can::allowed();
        }
        let lanes = state.projects.values_mut();
        for lane in lanes.flat_map(|project| &mut project.board.lanes) {
            let (BoardLaneView::WritableBoardLane { items, .. }
            | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
            for run in items.iter_mut().filter_map(|item| item.run.as_mut()) {
                run.can.approve = Can::allowed();
            }
        }
        state.assume_menu_bar(Some(true));
    })
}

fn press(rt: &mut Runtime<AppState>, controls: &[&str]) {
    for control in controls {
        if rt.find(control).is_some() {
            rt.click(control);
            rt.settle_all();
            rt.frame(1.0 / 60.0);
        }
    }
}

fn finished(error: Option<&str>) -> BackendEvent {
    BackendEvent::RunActionFinished {
        run_id: "run-142".to_owned(),
        label: "Approve".to_owned(),
        error: error.map(str::to_owned),
    }
}

/// Catches a second approval from the menu while the first one from the window is pending, an entry
/// that a failed or an old read keeps after the approval, and a refusal that the menu doesn't show.
#[test]
fn the_menu_knows_of_an_approval_from_a_place_that_shows_the_run() {
    for (scene, controls) in PLACES {
        let (mut rt, mut sent) = mount(scene);
        approvals(&mut sent);
        for error in [Some("The branch is gone"), None] {
            press(&mut rt, controls);
            assert_eq!(approvals(&mut sent), ["run-142"], "{scene}");
            let (_, label, enabled) = approve_item(&rt.state, 142);
            assert_eq!((label.as_str(), enabled), ("Approving…", false), "{scene}");
            assert_eq!(rt.state.approval_refusal("need-142"), None, "{scene}");
            pick(&mut rt, "need.approve:need-142");
            assert!(approvals(&mut sent).is_empty(), "{scene}");

            rt.update(|s, tx| s.apply_backend_event(finished(error), tx));
            rt.settle_all();
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.approval_refusal("need-142"), error, "{scene}");
        }

        assert_eq!(close(&mut rt), CloseResponse::Defer);
        let old = || [9, 142].map(|number| NeedView::from_raw(approval(number, true)));
        let mut overview = rt.state.overview.clone().expect("overview");
        overview.set_attention(old().into(), old().into());
        for event in [
            BackendEvent::AttentionLoadFailed("Unavailable".to_owned()),
            BackendEvent::AttentionLoaded {
                needs_you: old().into(),
                dismissed_needs: old().into(),
            },
            BackendEvent::OverviewLoaded(overview),
        ] {
            let case = format!("{scene}: {event:?}");
            rt.update(|s, tx| s.apply_backend_event(event, tx));
            pick(&mut rt, "need.approve:need-142");
            assert!(approvals(&mut sent).is_empty(), "{case}");
            let count = rt.state.menu_bar.icon.as_ref().expect("icon").look().count;
            assert_eq!(count, 1, "{case}");
            assert!(approve_item(&rt.state, 9).2, "{case}");
            let dismissed = rt.state.overview.iter().flat_map(|o| o.dismissed_needs());
            assert!(
                !dismissed
                    .into_iter()
                    .any(|need| need.run_id() == Some("run-142"))
            );
        }
    }
}

/// Catches a run that failed after its approval and never shows, and an approval that hides the
/// entry of another instance.
#[test]
fn only_the_approval_entry_of_an_approved_run_stays_hidden() {
    let (mut state, _sent) = state_with([approval(142, true)]);
    let mut tx = rune::Tx::at(1.0);
    assert!(state.approve_need("need-142"));
    state.apply_backend_event(finished(None), &mut tx);
    let read = || BackendEvent::AttentionLoaded {
        needs_you: [approval(142, true), failure(142)]
            .map(NeedView::from_raw)
            .into(),
        dismissed_needs: Vec::new(),
    };
    state.apply_backend_event(read(), &mut tx);
    assert!(!state.approve_need("need-142"));
    assert!(state.active_need("failed-142").is_some());

    let overview = state.overview.clone().expect("overview");
    state.reset_instance_state();
    state.overview = Some(overview);
    state.apply_backend_event(read(), &mut tx);
    assert_eq!(state.needs_you_total(), 2);
}

/// Catches a place that offers a run for approval while the approval from the menu is pending, and
/// one that stays locked after a refusal.
#[test]
fn a_place_that_shows_the_run_waits_for_the_approval_from_the_menu() {
    for (scene, controls) in PLACES {
        let (mut rt, mut sent) = mount(scene);
        approvals(&mut sent);
        pick(&mut rt, "need.approve:need-142");
        assert_eq!(approvals(&mut sent), ["run-142"], "{scene}");
        press(&mut rt, controls);
        assert!(approvals(&mut sent).is_empty(), "{scene}");
        // The menu of the card leaves it out.
        let button = controls[controls.len() - 1];
        let states = |button| accessibility_node(&rt, button)["states"].to_string();
        assert!(
            rt.find(button).is_none() || states(button).contains("disabled"),
            "{scene}"
        );

        let refused = finished(Some("The branch is gone"));
        rt.update(|s, tx| {
            s.board_ui.clear_transient();
            s.apply_backend_event(refused, tx);
        });
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        press(&mut rt, controls);
        assert_eq!(approvals(&mut sent), ["run-142"], "{scene}");
    }
}
