//! Read-only worker facts: core settings, provisioner, container, and gateway.

use rune::{Color, El, col, text};
use serde_json::Value;
use usine_rune_core::api::types::{ContainerLimitsView, ContainerView, WorkerConfigurationView};

use super::helpers::{prov_bool, prov_str, provisioner_tag, worker_kind_label};
use crate::state::machine_provider_label;
use crate::theme::UsineTheme;
use crate::ui::settings::editor::{fact_row, field_divider, status_pill};
use crate::ui::shell::inspector;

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

/// The stored connection settings, for people who can't edit them.
pub(super) fn worker_facts_section(worker: &WorkerConfigurationView, theme: &UsineTheme) -> El {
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
                    theme.colors.text_faint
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
                    theme.colors.text_faint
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
            status_pill(machine_provider_label(tag), theme.colors.info, theme),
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
                    .color(theme.colors.text_secondary),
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
                    .color(theme.colors.text_secondary),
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
                    .color(theme.colors.text_secondary)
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
                    theme.colors.text_faint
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
                    .color(theme.colors.text_faint),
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
                    theme.colors.text_secondary,
                ),
                theme,
            ))
            .child(field_divider(theme))
            .child(fact_row(
                "Gateway admin token",
                mono_fact(
                    format!("Read from {}", gw.admin_token_env),
                    theme.colors.text_secondary,
                ),
                theme,
            ));
        if !gw.llm_providers.is_empty() {
            facts = facts.child(field_divider(theme)).child(fact_row(
                "Gateway LLM providers",
                mono_fact(gw.llm_providers.join(", "), theme.colors.text_secondary),
                theme,
            ));
        }
    }

    inspector::section("Connection", None, facts, theme)
}
