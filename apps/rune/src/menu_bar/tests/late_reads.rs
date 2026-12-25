//! The menu while reads from before and after an approval arrive.

use usine_rune_core::api::types::FactoryOverview;

use super::*;

/// Catches an approved entry that an old read of Overview brings back, and a second approval for
/// it. The runtime sends such a read as a shell, and the read after the approval can fail.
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
    assert_eq!(approvals(&mut sent), ["run-12"]);
    for event in [
        BackendEvent::RunActionFinished {
            run_id: "run-12".to_owned(),
            label: "Approve".to_owned(),
            error: None,
        },
        BackendEvent::OverviewShellLoaded(old),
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
