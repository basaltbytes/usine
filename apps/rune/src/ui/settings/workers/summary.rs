//! Worker operational read summary card: slot occupancy, core facts, provisioner, container, and gateway facts.

use rune::{Color, El, col, el, icon, row, text};
use rune_kit::Callout;
use serde_json::Value;
use usine_rune_core::api::types::{ContainerLimitsView, ContainerView, WorkerConfigurationView};

use super::helpers::{prov_bool, prov_str, provisioner_tag, slot_cells_el, worker_kind_label};
use crate::state::machine_provider_label;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::settings::editor::{fact_row, field_divider, settings_card, status_pill};

fn format_container_limits_summary(
    container: &ContainerView,
    applied: Option<&ContainerLimitsView>,
) -> (Option<String>, Option<String>) {
    let fmt_cpus = |v: f64| {
        if (v - 1.0).abs() < f64::EPSILON {
            "1 CPU".to_owned()
        } else {
            format!("{v} CPUs")
        }
    };
    let shown = if let Some(app) = applied {
        Some(format!(
            "{}, {} MiB, {} processes",
            fmt_cpus(app.cpus),
            app.memory_mib,
            app.pids
        ))
    } else {
        let mut parts = Vec::new();
        if let Some(c) = container.cpus {
            parts.push(fmt_cpus(c));
        }
        if let Some(m) = container.memory_mib {
            parts.push(format!("{m} MiB"));
        }
        if let Some(p) = container.pids {
            parts.push(format!("{p} processes"));
        }
        (!parts.is_empty()).then(|| parts.join(", "))
    };

    let mut derived = Vec::new();
    if container.cpus.is_none() {
        derived.push("CPUs");
    }
    if container.memory_mib.is_none() {
        derived.push("memory");
    }
    if container.pids.is_none() {
        derived.push("processes");
    }
    let derived_note = (!derived.is_empty()).then(|| {
        let prefix = if applied.is_some() {
            "Derived at last preflight: "
        } else {
            "Derived at preflight: "
        };
        format!("{prefix}{}", derived.join(", "))
    });

    (shown, derived_note)
}

pub(super) fn worker_read_summary_card(worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
    let mut header_badges = row().gap(6.0).center_y().child(status_pill(
        worker_kind_label(&worker.kind),
        theme.colors.mauve,
        theme,
    ));
    if worker.paused {
        header_badges = header_badges.child(status_pill("Paused", theme.colors.warning, theme));
    }

    let mut body = col().w_full().gap(12.0);

    if worker.kind == "exe.dev" {
        body = body.child(
            Callout::warning()
                .title("Unsupported legacy worker kind")
                .description("This version of usine does not run exe.dev workers. Edit this worker to change its kind, or delete it.")
                .build(&theme.kit)
                .key("worker-legacy-exedev-notice"),
        );
    }

    if worker.paused {
        body = body.child(
            row()
                .w_full()
                .px(12.0)
                .py(8.0)
                .gap(8.0)
                .center_y()
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.warning.alpha(0.09))
                .border(1.0, tone_border(theme.colors.warning))
                .child(icon(&icons::PAUSE, 14.0).color(theme.colors.warning))
                .child(
                    text(
                        "This worker takes no new attempts while paused. Running attempts finish.",
                    )
                    .font(theme.kit.ty.small)
                    .color(theme.colors.warning)
                    .wrap(),
                ),
        );
    }

    // Slot occupancy section
    let slots_block = if let Some(slots) = worker.slots.as_ref() {
        let ratio = if slots.capacity == 0 {
            0.0_f32
        } else {
            (slots.leased as f32 / slots.capacity as f32).clamp(0.0, 1.0)
        };
        let slot_noun = if slots.capacity == 1 { "slot" } else { "slots" };
        col()
            .w_full()
            .gap(8.0)
            .padding(12.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.50))
            .border(1.0, theme.colors.border_subtle)
            .child(
                row()
                    .w_full()
                    .justify_between()
                    .center_y()
                    .flex_wrap()
                    .gap(8.0)
                    .child(
                        row()
                            .gap(12.0)
                            .center_y()
                            .child(slot_cells_el(slots, theme))
                            .child(
                                text(format!(
                                    "{} of {} {slot_noun} in use",
                                    slots.leased, slots.capacity
                                ))
                                .font(theme.tabular_sm())
                                .color(theme.colors.text),
                            ),
                    )
                    .child(
                        text(format!("{}% occupied", (ratio * 100.0).round() as u64))
                            .font(theme.tabular_xs())
                            .color(theme.colors.subtext0),
                    ),
            )
            .child(
                row()
                    .w_full()
                    .h(6.0)
                    .radius(999.0)
                    .fill(theme.colors.surface0)
                    .clip_soft(0.0)
                    .child(el().h(6.0).grow(ratio.max(0.0001)).fill(if ratio > 0.0 {
                        theme.colors.run_active
                    } else {
                        Color::TRANSPARENT
                    }))
                    .child(el().h(6.0).grow((1.0 - ratio).max(0.0001))),
            )
    } else {
        row()
            .w_full()
            .px(12.0)
            .py(8.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.crust.alpha(0.45))
            .border(1.0, theme.colors.border_subtle)
            .child(
                text("No attempts run until GitHub setup is complete.")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            )
    };
    body = body.child(slots_block);

    // Core & SSH facts
    let mut facts = col()
        .w_full()
        .gap(2.0)
        .child(fact_row(
            "Kind",
            text(worker_kind_label(&worker.kind))
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
            theme,
        ))
        .child(field_divider(theme))
        .child(fact_row(
            "Max concurrent attempts",
            text(if worker.provisioner.is_some() {
                format!(
                    "{} at the same time (one machine each)",
                    worker.max_concurrent_attempts
                )
            } else {
                format!("{} at the same time", worker.max_concurrent_attempts)
            })
            .font(theme.tabular_sm())
            .color(theme.colors.text),
            theme,
        ));

    let mono_fact = |val: String, color: Color| {
        let tip = val.clone();
        text(val)
            .font(theme.mono_sm())
            .color(color)
            .truncate()
            .shrink()
            .min_w(0.0)
            .help(tip)
    };

    if let Some(dest) = worker.destination.as_deref() {
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Destination",
            mono_fact(dest.to_owned(), theme.colors.text),
            theme,
        ));
    }
    if worker.kind == "ssh" && worker.provisioner.is_none() {
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Port",
            mono_fact(
                worker
                    .port
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "From SSH config".to_owned()),
                if worker.port.is_some() {
                    theme.colors.text
                } else {
                    theme.colors.overlay0
                },
            ),
            theme,
        ));
    }
    if let Some(root) = worker.root.as_deref() {
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Root",
            mono_fact(root.to_owned(), theme.colors.text),
            theme,
        ));
    }
    if worker.kind == "ssh" {
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Identity file",
            mono_fact(
                worker
                    .identity_file
                    .clone()
                    .unwrap_or_else(|| "From SSH config".to_owned()),
                if worker.identity_file.is_some() {
                    theme.colors.text
                } else {
                    theme.colors.overlay0
                },
            ),
            theme,
        ));
    }

    // Provisioner facts (shows env var names only, never secret values)
    if let Some(prov) = worker.provisioner.as_ref() {
        let tag = provisioner_tag(prov);
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Provisioner",
            status_pill(machine_provider_label(tag), theme.colors.sapphire, theme),
            theme,
        ));
        match tag {
            "hetzner" => {
                if let Some(st) = prov_str(prov, "serverType", "server_type") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Server type",
                        text(st.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(loc) = prov_str(prov, "location", "location") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Location",
                        text(loc.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(img) = prov_str(prov, "image", "image") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Image",
                        text(img.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(ssh_key) = prov_str(prov, "sshKey", "ssh_key") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "SSH key",
                        text(ssh_key.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(net) = prov_str(prov, "network", "network") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Network",
                        text(net.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(fw) = prov_str(prov, "firewall", "firewall") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Firewall",
                        text(fw.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
            }
            "boxd" => {
                if let Some(snap) = prov_str(prov, "snapshot", "snapshot") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Snapshot",
                        text(snap.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(reg) = prov_str(prov, "region", "region") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Region",
                        text(reg.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(sz) = prov_str(prov, "size", "size") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Size",
                        text(sz.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                facts = facts.child(field_divider(theme)).child(fact_row(
                    "Isolation",
                    text(if prov_bool(prov, "isolated", true) {
                        "Isolated"
                    } else {
                        "Snapshot default"
                    })
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext1),
                    theme,
                ));
            }
            "boat" => {
                if let Some(sz) = prov_str(prov, "size", "size") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Size",
                        text(sz.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
                if let Some(snap) = prov_str(prov, "snapshot", "snapshot") {
                    facts = facts.child(field_divider(theme)).child(fact_row(
                        "Snapshot",
                        text(snap.to_owned())
                            .font(theme.mono_sm())
                            .color(theme.colors.text),
                        theme,
                    ));
                }
            }
            _ => {}
        }

        if let Some(token_env) = prov_str(prov, "tokenEnv", "token_env") {
            facts = facts.child(field_divider(theme)).child(fact_row(
                "API token variable",
                text(format!("Read from {token_env}"))
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1),
                theme,
            ));
        }

        if let Some(keys) = prov
            .get("apiKeys")
            .or_else(|| prov.get("api_keys"))
            .and_then(Value::as_object)
            && !keys.is_empty()
        {
            let summary: Vec<String> = keys
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|env| format!("{k} -> {env}")))
                .collect();
            facts = facts.child(field_divider(theme)).child(fact_row(
                "Provider API key variables",
                text(summary.join(", "))
                    .font(theme.mono_sm())
                    .color(theme.colors.subtext1)
                    .wrap(),
                theme,
            ));
        }
    }

    // Container facts
    if let Some(container) = worker.container.as_ref() {
        let (shown_limits, derived_note) =
            format_container_limits_summary(container, worker.container_limits.as_ref());
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Container image",
            mono_fact(
                container
                    .image
                    .clone()
                    .unwrap_or_else(|| "Default for this release".to_owned()),
                if container.image.is_some() {
                    theme.colors.text
                } else {
                    theme.colors.overlay0
                },
            ),
            theme,
        ));
        let mut limits_col = col().gap(2.0).items_end();
        if let Some(s) = shown_limits {
            limits_col =
                limits_col.child(text(s).font(theme.tabular_sm()).color(theme.colors.text));
        }
        if let Some(d) = derived_note {
            limits_col = limits_col.child(
                text(d)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.overlay0),
            );
        }
        facts = facts.child(field_divider(theme)).child(fact_row(
            "Container limits",
            limits_col,
            theme,
        ));
    }

    // Gateway facts
    if let Some(gw) = worker.gateway.as_ref() {
        facts = facts
            .child(field_divider(theme))
            .child(fact_row(
                "Gateway domain",
                mono_fact(gw.domain.clone(), theme.colors.text),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Gateway destination",
                mono_fact(
                    format!("{} (admin port {})", gw.destination, gw.admin_port),
                    theme.colors.subtext1,
                ),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Gateway admin token",
                mono_fact(
                    format!("Read from {}", gw.admin_token_env),
                    theme.colors.subtext1,
                ),
                theme,
            ));
        if !gw.llm_providers.is_empty() {
            facts = facts.child(field_divider(theme)).child(fact_row(
                "Gateway LLM providers",
                mono_fact(gw.llm_providers.join(", "), theme.colors.subtext1),
                theme,
            ));
        }
    }

    body = body.child(facts);

    settings_card(
        "Worker status & configuration",
        Some("Live slot occupancy and effective runtime configuration."),
        Some(header_badges),
        body,
        theme,
    )
}
