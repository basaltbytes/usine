use super::*;

/// Catches defaults that a restart loses, and an effort that stays after the member's defaults have
/// none, so that new conversations don't use the default one of the agent.
#[test]
fn the_defaults_are_saved_with_and_without_an_effort() {
    let mut folder = TempDir::new().expect("temp dir");
    let mut saved = connection("work", ORIGIN, false);
    for effort in [Effort::new("persistent"), None] {
        let has_defaults = |computer: &ThisComputer| {
            let settings = &computer.settings;
            settings.agent.as_deref() == Some("codex")
                && settings.model.as_deref() == Some("gpt-next")
                && settings.effort == effort
        };
        let launch = |connection: &Value| Launch {
            connections: json!([connection]),
            ..Launch::default()
        };
        let app = App::launch(folder, launch(&saved));
        app.send(ComputerCommand::SetDefaults {
            harness: "codex".to_owned(),
            model: "gpt-next".to_owned(),
            effort: effort.clone(),
        });
        app.wait("the defaults", has_defaults);
        saved["computer"] = app.settings();
        let app = App::launch(app.quit(), launch(&saved));
        app.wait("the saved defaults", has_defaults);
        folder = app.quit();
    }
}
