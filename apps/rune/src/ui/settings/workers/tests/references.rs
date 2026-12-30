//! The agents and loops that the deletion of a worker names.

use crate::ui::tests_layout::mount_scene;

use super::collect_texts;

const WORKER: &str = "eu-hetzner-1";

/// Catches a deletion that doesn't name what still targets the worker, or that names the rest.
#[test]
fn deleting_a_worker_names_the_agents_and_loops_that_target_it() {
    let (mut rt, _sent) = mount_scene("worker-detail", (1360.0, 3200.0), |s| {
        let configuration = s.configuration.as_mut().expect("configuration");
        for agent in &mut configuration.agents {
            let target = if agent.name == "coding-agent" {
                WORKER
            } else {
                "local"
            };
            agent.workers = Some(vec![target.to_owned()]);
        }
        for entry in &mut configuration.loops {
            entry.workers = (entry.name == "core/implement").then(|| vec![WORKER.to_owned()]);
        }
    });
    let named = |texts: &[String], name: &str| texts.iter().any(|text| text.contains(name));
    let agents = rt
        .state
        .configuration
        .as_ref()
        .expect("configuration")
        .agents
        .len();
    assert!(agents > 1, "the scene needs an agent on another worker");
    assert!(!named(&collect_texts(&rt), "agent:coding-agent"));

    rt.click("entity-delete-arm-worker-eu-hetzner-1");
    rt.frame(1.0 / 60.0);

    let texts = collect_texts(&rt);
    assert!(named(&texts, "agent:coding-agent"));
    assert!(named(&texts, "core/implement"));
    assert_eq!(
        texts.iter().filter(|text| text.contains("agent:")).count(),
        1
    );
    assert!(!named(&texts, "core/review"));
}
