use super::{SIZES, mount_scene};

#[test]
fn settings_tabs_stay_in_place_when_switching_tabs() {
    for size in SIZES {
        let tab_origin = |scene: &str| {
            let (rt, _rx) = mount_scene(scene, size, |_| {});
            let elements = rt.elements();
            let tab = elements
                .iter()
                .find(|e| {
                    e.key.as_deref().is_some_and(|key| {
                        key == "instance-settings-tabs" || key.starts_with("project-settings-tabs-")
                    })
                })
                .unwrap_or_else(|| panic!("missing settings tabs in {scene}"));
            (tab.rect[0], tab.rect[1])
        };

        assert_eq!(
            tab_origin("project-settings"),
            tab_origin("project-access"),
            "project settings tabs shifted at {size:?}"
        );
        assert_eq!(
            tab_origin("instance-settings"),
            tab_origin("access"),
            "instance settings tabs shifted at {size:?}"
        );
        assert_eq!(
            tab_origin("instance-settings"),
            tab_origin("history"),
            "instance history tabs shifted at {size:?}"
        );
    }
}
