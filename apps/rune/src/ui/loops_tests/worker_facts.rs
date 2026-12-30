//! The workers that the drawer of a loop shows to a member who can't change the loop.

use serde_json::json;

use super::read_only::{implement, read, refresh, shows_text};
use super::{build_loops_runtime, project_entity};

/// Catches facts that ignore the agent's workers, or that call hidden workers unrestricted.
#[test]
fn a_viewer_reads_the_workers_that_the_loop_and_its_agent_allow() {
    let (mut rt, _rx) = build_loops_runtime("loops-drawer-read-only");
    let owned = |names: &[&str]| names.iter().map(ToString::to_string).collect::<Vec<_>>();
    for (own, agent, shown) in [
        (None, None, "Any worker"),
        (None, Some(["gpu", "arm"]), "gpu, arm"),
        (Some(["local", "arm"]), Some(["gpu", "arm"]), "arm"),
        (Some(["local", "gpu"]), None, "local, gpu"),
    ] {
        let project = project_entity(&rt.state);
        let mut entity = implement(&rt);
        entity.value["workers"] = own.map_or(json!(null), |own| json!(own));
        let configuration = rt.state.configuration.as_mut().expect("configuration");
        for entry in &mut configuration.agents {
            entry.workers = agent.map(|names| owned(&names));
        }
        read(&mut rt, Some(project), entity);
        assert!(shows_text(&rt, shown), "{own:?} and {agent:?}");
    }

    let configuration = rt.state.configuration.as_mut().expect("configuration");
    configuration.workers.clear();
    refresh(&mut rt);
    assert!(!shows_text(&rt, "Workers"));
}
