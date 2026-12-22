//! GPU-accelerated interactive Flow canvas: themed surface, two-layer vector
//! `Shape` edges, live pan/zoom transforms, Space-pan shield, and top-left outline HUD controls.

use rune::{Cursor, Cx, Drag, El, LineCap, Phase, Shape, Tx, canvas_with_live, el, icon, row};
use rune_kit::zoom_pan;
use usine_rune_core::api::types::ConfigurationView;
use usine_rune_core::flow::{
    EdgeKind, FLOW_SIZES, Focus, LayoutEdge, LayoutNode, arrowhead_triangle, hit_test_edges,
    same_label, sample_rounded_polyline, split_dashed,
};

use crate::commands::ids;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::with_shortcut_help;
use crate::ui::loops::nodes::{
    LoopNodeProps, label_node, lifted_accent_color, loop_node, new_label_node,
};
use crate::ui::loops::state::{DRAWER_WIDTH, FlowSceneData, close_loop_drawer};

/// Renders the interactive Flow canvas viewport with edges, nodes, and top-left outline controls.
pub fn view(
    state: &AppState,
    project_id: &str,
    scene: &FlowSceneData,
    theme: &UsineTheme,
    cx: &mut Cx<AppState>,
) -> El {
    let ui = &state.loops_ui;
    let drawer_open = ui.drawer_loop.is_some();

    // Frame-0 camera preview before `on_layout_tx` commits `viewport_initialized_for`.
    // Because `LoopDrawer` floats over the right side of the full-bleed canvas, reserve its width
    // when open so nodes open centered in the unobstructed area.
    let viewport_key = format!("flow-viewport-{project_id}");
    if ui.viewport_initialized_for.as_deref() != Some(project_id)
        && !ui.loading_entities
        && let Some([w, h]) = cx.layout_size(&viewport_key)
        && w > 0.0
        && h > 0.0
    {
        let right_inset = if drawer_open {
            DRAWER_WIDTH + 24.0
        } else {
            0.0
        };
        let avail_w = (w - right_inset).max(200.0);
        let content_w = scene.layout.width.max(FLOW_SIZES.column);
        let zoom = ((avail_w - 48.0) / content_w).clamp(0.4, 1.0);
        let x = 24.0_f32.max(((avail_w - content_w * zoom) * 0.5).round());
        ui.live_pan.set([x, 24.0]);
        ui.live_zoom.set(zoom);
        ui.live_zoom_label
            .set(format!("{}%", (zoom * 100.0).round() as i32));
    }

    ui.live_hover.sync_scene(
        &scene.labels,
        &scene.effective_loops,
        &scene.layout.edges,
        ui.selected.as_ref(),
    );

    let world = build_world(state, scene, theme);

    let edges_for_move = scene.layout.edges.clone();
    let edges_for_click = scene.layout.edges.clone();
    let layout_for_init = scene.layout.clone();
    let layout_for_smart = scene.layout.clone();
    let project_for_init = project_id.to_owned();
    let vp_key_drag = viewport_key.clone();
    let vp_key_shield = viewport_key.clone();

    let mut viewport = el()
        .key(viewport_key)
        .grow(1.0)
        .h_full()
        .min_w(0.0)
        .min_h(0.0)
        .clip_soft(0.0)
        .fill(theme.colors.canvas)
        .focusable(true)
        .cursor(if ui.space_held {
            Cursor::Grabbing
        } else {
            Cursor::Grab
        })
        .on_layout_tx(move |s: &mut AppState, rect, tx| {
            let [_, _, w, h] = rect;
            if w <= 0.0 || h <= 0.0 {
                tx.live_only();
                return;
            }
            s.loops_ui.viewport_size = [w, h];
            s.loops_ui.viewport_measured = true;
            if !s.loops_ui.loading_entities
                && s.loops_ui.viewport_initialized_for.as_deref() != Some(project_for_init.as_str())
            {
                s.loops_ui.viewport_initialized_for = Some(project_for_init.clone());
                let open_drawer = s.loops_ui.drawer_loop.is_some();
                s.loops_ui.opening_viewport(&layout_for_init, open_drawer);
            }
            tx.live_only();
        })
        .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            handle_canvas_drag(s, d, &edges_for_click, &vp_key_drag, tx, true);
        })
        .on_wheel(|s: &mut AppState, e, tx| {
            if e.mods.cmd || e.mods.ctrl {
                let factor = zoom_pan::wheel_zoom_factor(-e.dy);
                let next_zoom = s.loops_ui.zoom * factor;
                s.loops_ui.zoom_at(next_zoom, [e.x, e.y]);
                tx.live_only();
                return true;
            }
            let next_pan = [s.loops_ui.pan[0] + e.dx, s.loops_ui.pan[1] + e.dy];
            let zoom = s.loops_ui.zoom;
            s.loops_ui.set_camera(next_pan, zoom);
            tx.live_only();
            true
        })
        .on_magnify(|s: &mut AppState, e, tx| {
            let factor = zoom_pan::magnify_zoom_factor(e.delta);
            let next_zoom = s.loops_ui.zoom * factor;
            s.loops_ui.zoom_at(next_zoom, [e.x, e.y]);
            tx.live_only();
            true
        })
        .on_smart_magnify(move |s: &mut AppState, _x, _y, tx| {
            let open_drawer = s.loops_ui.drawer_loop.is_some();
            s.loops_ui.fit_to_layout(&layout_for_smart, open_drawer);
            tx.live_only();
            true
        })
        .on_pointer_move_local(move |s: &mut AppState, p, tx| {
            let zoom = s.loops_ui.zoom.max(0.1);
            let world_pt = [
                (p.x - s.loops_ui.pan[0]) / zoom,
                (p.y - s.loops_ui.pan[1]) / zoom,
            ];
            let hit = hit_test_edges(&edges_for_move, world_pt, 8.0 / zoom);
            match hit {
                Some(edge) => {
                    s.loops_ui.live_hover.set_line_hover(edge.id.clone());
                }
                None => {
                    s.loops_ui.live_hover.clear_line_hover();
                }
            }
            tx.live_only();
        })
        .on_hover_change(|s: &mut AppState, inside, tx| {
            if !inside {
                s.loops_ui.live_hover.clear_line_hover();
            }
            tx.live_only();
        })
        .on_key(|s: &mut AppState, ev, tx| crate::ui::loops::handle_key(s, ev, tx))
        .on_key_up(|s: &mut AppState, ev, _| crate::ui::loops::handle_key_up(s, ev))
        .child(world);

    if ui.space_held {
        let shield = el()
            .key("flow-space-shield")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .cursor(Cursor::Grabbing)
            .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
                handle_canvas_drag(s, d, &[], &vp_key_shield, tx, false);
            })
            .on_key_up(|s: &mut AppState, ev, _| crate::ui::loops::handle_key_up(s, ev));
        viewport = viewport.child(shield);
    }

    viewport.child(hud_controls(state, &scene.layout, theme))
}

fn handle_canvas_drag(
    s: &mut AppState,
    d: &mut Drag,
    edges: &[LayoutEdge],
    viewport_key: &str,
    tx: &mut Tx,
    allow_click_select: bool,
) {
    match d.phase {
        Phase::Down => {
            tx.focus(viewport_key, false);
            d.set_data_xy(s.loops_ui.pan);
            tx.live_only();
        }
        Phase::Move => {
            let [sx, sy] = d.data_xy();
            let zoom = s.loops_ui.zoom;
            s.loops_ui.set_camera([sx + d.dx, sy + d.dy], zoom);
            tx.live_only();
        }
        Phase::Up if d.cancelled() => {
            let start = d.data_xy();
            let zoom = s.loops_ui.zoom;
            s.loops_ui.set_camera(start, zoom);
            tx.live_only();
        }
        Phase::Up => {
            if allow_click_select && d.dx.hypot(d.dy) < 4.0 {
                let zoom = s.loops_ui.zoom.max(0.1);
                let world_pt = [
                    (d.x - s.loops_ui.pan[0]) / zoom,
                    (d.y - s.loops_ui.pan[1]) / zoom,
                ];
                if let Some(edge) = hit_test_edges(edges, world_pt, 8.0 / zoom) {
                    s.loops_ui.open_moment = None;
                    s.loops_ui.open_label = None;
                    close_loop_drawer(s);
                    s.loops_ui.selected = Some(Focus::Line(edge.id.clone()));
                    return;
                }
                let had_open = s.loops_ui.selected.is_some()
                    || s.loops_ui.open_moment.is_some()
                    || s.loops_ui.open_label.is_some()
                    || s.loops_ui.drawer_loop.is_some();
                if had_open {
                    s.loops_ui.selected = None;
                    s.loops_ui.open_moment = None;
                    s.loops_ui.open_moment_anchor = None;
                    s.loops_ui.open_label = None;
                    close_loop_drawer(s);
                    return;
                }
            }
            tx.live_only();
        }
    }
}

fn build_world(state: &AppState, scene: &FlowSceneData, theme: &UsineTheme) -> El {
    let ui = &state.loops_ui;
    let config = state.configuration.as_ref();

    let edge_w = (scene.layout.width + 64.0).max(1.0);
    let edge_h = (scene.layout.height + 120.0).max(1.0);

    // Two-layer vector Shape edges driven by `LiveRev`: dimmed edges draw at full opacity into
    // their own Shape mounted with `.layer_opacity(0.15)` to avoid translucent joint
    // double-blending, and pointer hover repaints edges without running `view()`.
    let hover_dim = ui.live_hover.clone();
    let hover_lit = ui.live_hover.clone();

    let mut world = el()
        .key("flow-world")
        .origin(0.0, 0.0)
        .live_offset(&ui.live_pan)
        .live_scale(&ui.live_zoom)
        .child(
            canvas_with_live(&ui.live_hover.edges_rev, move |_, _, mut shape| {
                hover_dim.for_each_edge(false, |edge| draw_edge(&mut shape, edge));
                shape
            })
            .key("flow-edges-dimmed")
            .absolute(0.0, 0.0)
            .size(edge_w, edge_h)
            .layer_opacity(0.15)
            .a11y_hidden(),
        )
        .child(
            canvas_with_live(&ui.live_hover.edges_rev, move |_, _, mut shape| {
                hover_lit.for_each_edge(true, |edge| draw_edge(&mut shape, edge));
                shape
            })
            .key("flow-edges-lit")
            .absolute(0.0, 0.0)
            .size(edge_w, edge_h)
            .a11y_hidden(),
        );

    // Mount node cards in keyboard reading order: each label followed by its home loops, then
    // unhomed loops, then the New label slot.
    let mut label_nodes_by_idx: Vec<Option<[f32; 4]>> = vec![None; scene.labels.len()];
    let mut loop_nodes: Vec<(Option<usize>, String, [f32; 4])> = Vec::new();
    for node in &scene.layout.nodes {
        match node {
            LayoutNode::Label { label_name, .. } => {
                if let Some(idx) = scene
                    .labels
                    .iter()
                    .position(|l| same_label(&l.name, label_name))
                {
                    label_nodes_by_idx[idx] = Some(node.rect());
                }
            }
            LayoutNode::Loop {
                loop_id,
                home_label_index,
                ..
            } => {
                loop_nodes.push((*home_label_index, loop_id.clone(), node.rect()));
            }
        }
    }

    for (idx, label) in scene.labels.iter().enumerate() {
        if let Some(rect) = label_nodes_by_idx[idx] {
            let is_selected = matches!(&ui.selected, Some(Focus::Label(n)) if same_label(n, &label.name))
                || ui.open_label.as_ref().is_some_and(|f| {
                    f.original_name
                        .as_deref()
                        .is_some_and(|orig| same_label(orig, &label.name))
                });
            let opacity = ui.live_hover.label_opacity(&label.name);
            world = world.child(label_node(label, rect, is_selected, &opacity, theme));
        }
        for (home, loop_id, rect) in &loop_nodes {
            if *home == Some(idx)
                && let Some(card) = build_loop_card(state, scene, config, loop_id, *rect, theme)
            {
                world = world.child(card);
            }
        }
    }

    for (home, loop_id, rect) in &loop_nodes {
        if home.is_none()
            && let Some(card) = build_loop_card(state, scene, config, loop_id, *rect, theme)
        {
            world = world.child(card);
        }
    }

    let creating_label = ui.open_label.as_ref().is_some_and(|f| f.is_new);
    world.child(new_label_node(scene.slot, creating_label, theme))
}

fn build_loop_card(
    state: &AppState,
    scene: &FlowSceneData,
    config: Option<&ConfigurationView>,
    loop_id: &str,
    rect: [f32; 4],
    theme: &UsineTheme,
) -> Option<El> {
    let ui = &state.loops_ui;
    let flow = scene.effective_loops.iter().find(|lp| lp.id == loop_id)?;
    let paused = config
        .and_then(|cfg| cfg.loops.iter().find(|lp| lp.name == loop_id))
        .is_some_and(|lp| lp.paused);
    let agent_info = config.and_then(|cfg| cfg.agents.iter().find(|a| a.name == flow.agent));
    let changed = ui.drafts.loops.contains_key(loop_id);
    let failed = ui
        .drafts
        .loops
        .get(loop_id)
        .is_some_and(|d| d.failure.is_some())
        || ui.save_errors.contains_key(&format!("loop:{loop_id}"));
    let selected = matches!(&ui.selected, Some(Focus::Loop(id)) if id == loop_id)
        || ui.drawer_loop.as_deref() == Some(loop_id);
    let problems = ui.problems_for_loop(loop_id);
    let opacity = ui.live_hover.loop_opacity(loop_id);

    Some(loop_node(
        LoopNodeProps {
            flow,
            rect,
            labels: &scene.labels,
            agent_info,
            capabilities: &state.capabilities,
            paused,
            changed,
            failed,
            selected,
            opacity: &opacity,
            open_moment: ui.open_moment.as_ref(),
            problems: &problems,
        },
        theme,
    ))
}

fn draw_edge(shape: &mut Shape, edge: &LayoutEdge) {
    if edge.points.len() < 2 {
        return;
    }
    let color = lifted_accent_color(&edge.accent_hex);
    let stroke_w = 1.5;
    let sampled = sample_rounded_polyline(&edge.points, FLOW_SIZES.radius, 6.0);
    let current = std::mem::take(shape);
    let mut next = match edge.kind {
        EdgeKind::Start => {
            let mut s = current;
            if let Some(&p0) = edge.points.first() {
                s = s.line(p0, p0, 6.0, LineCap::Round, color);
            }
            for (a, b) in split_dashed(&sampled, 5.0, 3.0) {
                s = s.line(a, b, stroke_w, LineCap::Butt, color);
            }
            s
        }
        EdgeKind::Adds => current.stroke_with(sampled, false, stroke_w, LineCap::Round, color),
    };
    if let Some(tri) = arrowhead_triangle(&edge.points, 7.0, 8.0) {
        next = next.fill(tri.to_vec(), color);
    }
    *shape = next;
}

fn hud_outline_btn(
    key: &str,
    glyph: &'static rune::Icon,
    tip: &'static str,
    theme: &UsineTheme,
    action: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    row()
        .key(key)
        .size(28.0, 28.0)
        .center()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.canvas.alpha(0.88))
        .border(1.0, theme.colors.border_input)
        .hover(theme.colors.surface)
        .cursor(Cursor::Pointer)
        .help(tip)
        .on_press_tx(action)
        .child(icon(glyph, 14.0).color(theme.colors.text_secondary))
}

fn hud_controls(
    state: &AppState,
    layout: &usine_rune_core::flow::FlowLayout,
    theme: &UsineTheme,
) -> El {
    let layout_for_fit = layout.clone();
    let zoom_in_btn = hud_outline_btn(
        "flow-zoom-in",
        &icons::ZOOM_IN,
        "Zoom in",
        theme,
        |s, tx| {
            s.loops_ui.zoom_in();
            tx.live_only();
        },
    );

    let zoom_out_btn = hud_outline_btn(
        "flow-zoom-out",
        &icons::ZOOM_OUT,
        "Zoom out",
        theme,
        |s, tx| {
            s.loops_ui.zoom_out();
            tx.live_only();
        },
    );

    let fit_btn = hud_outline_btn(
        "flow-zoom-fit",
        &icons::FIT_IN,
        "Fit the flow in view",
        theme,
        move |s, tx| {
            let drawer_open = s.loops_ui.drawer_loop.is_some();
            s.loops_ui.fit_to_layout(&layout_for_fit, drawer_open);
            tx.live_only();
        },
    );

    row()
        .key("flow-hud")
        .pin(Some(16.0), Some(12.0), None, None)
        .gap(4.0)
        .center_y()
        .wheel_passes_below()
        .children(
            [
                (zoom_in_btn, ids::FLOW_ZOOM_IN),
                (zoom_out_btn, ids::FLOW_ZOOM_OUT),
                (fit_btn, ids::FLOW_FIT),
            ]
            .map(|(button, id)| with_shortcut_help(button, state.commands.chord(id))),
        )
}
