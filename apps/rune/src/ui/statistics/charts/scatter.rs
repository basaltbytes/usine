//! Pre-parsed scatter plot data cache and interactive daily task duration scatter chart.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use rune::{Cursor, El, Shape, canvas_with, canvas_with_live, col, el, memo, row, text};
use usine_rune_core::api::types::{
    BoardTaskView, FactoryOverview, ProjectView, StatisticsView, StatisticsWindow,
};

use super::{
    DAY_MS, DurationAxis, MINUTE_MS, clamp_tooltip_pos, floating_chart_tooltip,
    parse_rfc3339_millis, push_dashed_hline, push_dot, sampled_x_indices,
};
use crate::state::{AppState, Route};
use crate::theme::UsineTheme;
use crate::ui::statistics::{span_label, theme_fingerprint, utc_day_label};

const SCATTER_PLOT_H: f32 = 184.0;
const SCATTER_PAD_X: f32 = 10.0;
const SCATTER_PAD_TOP: f32 = 10.0;
const SCATTER_PAD_BOTTOM: f32 = 10.0;
const SCATTER_HIT_RADIUS: f32 = 16.0;
const SCATTER_TIP_W: f32 = 248.0;
const SCATTER_TIP_H: f32 = 72.0;

// ---------------------------------------------------------------------------
// Enriched Scatter Plot Cache (`ScatterPlotData` + Cached Task Titles)
// ---------------------------------------------------------------------------

/// One pre-normalized, pre-formatted completed task dot inside [`ScatterPlotData`].
#[derive(Clone, Debug)]
pub(crate) struct ScatterPoint {
    pub(crate) x_frac: f32,
    pub(crate) y_frac: f32,
    pub(crate) repository: String,
    pub(crate) number: u64,
    pub(crate) title: Option<String>,
    pub(crate) project_id: Option<String>,
    pub(crate) merged_day_label: String,
    pub(crate) duration_label: String,
}

/// Lightweight O(projects * lanes) order-independent fingerprint of cached task title and project
/// sources on [`AppState`] so [`ScatterPlotData`] automatically picks up titles as soon as
/// `projects_full`, `projects`, `folded_lanes`, or `overview` populate.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct ScatterContextFingerprint {
    projects_full_len: usize,
    projects_full_items: usize,
    projects_full_mix: u64,
    projects_len: usize,
    projects_items: usize,
    projects_mix: u64,
    folded_lanes_items: usize,
    overview_projects_len: usize,
    overview_projects_items: usize,
    overview_identities_len: usize,
    overview_identities_mix: u64,
}

fn mix_project_items(project: &ProjectView) -> (usize, u64) {
    let mut count = 0usize;
    let mut mix = project.project_id().len() as u64;
    for lane in &project.board.lanes {
        let items = lane.items();
        count = count.saturating_add(items.len());
        if let Some(first) = items.first() {
            mix ^= first
                .number
                .wrapping_mul(0x9e37_79b9_7f4a_7c15)
                .wrapping_add(first.title.len() as u64);
        }
        if let Some(last) = items.last() {
            mix ^= last
                .number
                .wrapping_mul(0xbf58_476d_1ce4_e5b9)
                .wrapping_add(last.title.len() as u64);
        }
    }
    (count, mix)
}

impl ScatterContextFingerprint {
    pub(crate) fn from_state(state: &AppState) -> Self {
        let mut projects_full_items = 0usize;
        let mut projects_full_mix = 0u64;
        for project in state.projects_full.values() {
            let (c, m) = mix_project_items(project);
            projects_full_items = projects_full_items.saturating_add(c);
            projects_full_mix = projects_full_mix.wrapping_add(m);
        }

        let mut projects_items = 0usize;
        let mut projects_mix = 0u64;
        for project in state.projects.values() {
            let (c, m) = mix_project_items(project);
            projects_items = projects_items.saturating_add(c);
            projects_mix = projects_mix.wrapping_add(m);
        }

        let folded_lanes_items: usize = state
            .folded_lanes
            .values()
            .map(|lane| lane.items.len())
            .sum();

        let (overview_projects_len, overview_projects_items, overview_identities_len, id_mix) =
            if let Some(overview) = &state.overview {
                let projects = overview.projects();
                let mut op_items = 0usize;
                for project in projects {
                    let (c, _) = mix_project_items(project);
                    op_items = op_items.saturating_add(c);
                }
                let identities = overview.identities();
                let mut im = 0u64;
                if let Some(first) = identities.first() {
                    im ^= first
                        .number
                        .wrapping_mul(0x9e37_79b9_7f4a_7c15)
                        .wrapping_add(first.title.len() as u64);
                }
                if let Some(last) = identities.last() {
                    im ^= last
                        .number
                        .wrapping_mul(0xbf58_476d_1ce4_e5b9)
                        .wrapping_add(last.title.len() as u64);
                }
                (projects.len(), op_items, identities.len(), im)
            } else {
                (0, 0, 0, 0)
            };

        Self {
            projects_full_len: state.projects_full.len(),
            projects_full_items,
            projects_full_mix,
            projects_len: state.projects.len(),
            projects_items,
            projects_mix,
            folded_lanes_items,
            overview_projects_len,
            overview_projects_items,
            overview_identities_len,
            overview_identities_mix: id_mix,
        }
    }
}

/// O(1) structural fingerprint invalidating cached [`ScatterPlotData`] on reducer updates
/// (`data_revision`), direct test mutations to `StatisticsUiState::data_by_window`, and cached
/// project/identity title loads.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ScatterFingerprint {
    data_revision: u64,
    window: StatisticsWindow,
    from: String,
    to: String,
    bucket: String,
    tasks_len: usize,
    first_task: Option<(String, u64, u64, String)>,
    last_task: Option<(String, u64, u64, String)>,
    median_millis: Option<u64>,
    context: ScatterContextFingerprint,
}

impl ScatterFingerprint {
    pub(crate) fn from_statistics(
        statistics: &StatisticsView,
        data_revision: u64,
        context: ScatterContextFingerprint,
    ) -> Self {
        Self {
            data_revision,
            window: statistics.window,
            from: statistics.from.clone(),
            to: statistics.to.clone(),
            bucket: statistics.bucket.clone(),
            tasks_len: statistics.tasks.len(),
            first_task: statistics.tasks.first().map(|t| {
                (
                    t.repository.clone(),
                    t.number,
                    t.duration_millis,
                    t.merged_at.clone(),
                )
            }),
            last_task: statistics.tasks.last().map(|t| {
                (
                    t.repository.clone(),
                    t.number,
                    t.duration_millis,
                    t.merged_at.clone(),
                )
            }),
            median_millis: statistics.median_millis,
            context,
        }
    }
}

/// Pre-parsed and pre-normalized scatter plot geometry and tooltip metadata for
/// [`task_scatter_chart`], computed once per statistics payload + task-title context instead of
/// on every `view()`.
#[derive(Clone, Debug)]
pub(crate) struct ScatterPlotData {
    pub(crate) tick_labels: Vec<&'static str>,
    pub(crate) tick_fracs: Arc<[f32]>,
    pub(crate) points: Arc<[ScatterPoint]>,
    pub(crate) median_frac: Option<f32>,
    pub(crate) x_labels: Vec<String>,
    pub(crate) multi_repo: bool,
}

fn record_board_task_titles(titles: &mut HashMap<(String, u64), String>, card: &BoardTaskView) {
    let repo_key = card.repository.to_ascii_lowercase();
    if !card.title.trim().is_empty() {
        titles
            .entry((repo_key.clone(), card.number))
            .or_insert_with(|| card.title.clone());
    }
    for member in &card.items {
        let member_repo = member
            .item_key
            .split_once('#')
            .map(|(r, _)| r.to_ascii_lowercase())
            .unwrap_or_else(|| repo_key.clone());
        let chosen = if !member.title.trim().is_empty() {
            &member.title
        } else if !card.title.trim().is_empty() {
            &card.title
        } else {
            continue;
        };
        titles
            .entry((member_repo, member.number))
            .or_insert_with(|| chosen.clone());
    }
}

fn build_task_title_index(state: &AppState) -> HashMap<(String, u64), String> {
    let mut titles: HashMap<(String, u64), String> = HashMap::new();

    // 1. Full project views (highest fidelity — includes folded/settled/merged tasks).
    for project in state.projects_full.values() {
        for lane in &project.board.lanes {
            for card in lane.items() {
                record_board_task_titles(&mut titles, card);
            }
        }
    }

    // 2. Board project views.
    for project in state.projects.values() {
        for lane in &project.board.lanes {
            for card in lane.items() {
                record_board_task_titles(&mut titles, card);
            }
        }
    }

    // 3. Loaded paginated folded lanes.
    for lane in state.folded_lanes.values() {
        for card in &lane.items {
            record_board_task_titles(&mut titles, card);
        }
    }

    // 4. Overview embedded projects & identities.
    if let Some(overview) = &state.overview {
        for project in overview.projects() {
            for lane in &project.board.lanes {
                for card in lane.items() {
                    record_board_task_titles(&mut titles, card);
                }
            }
        }
        for identity in FactoryOverview::identities(overview) {
            let repo_key = identity.repository.to_ascii_lowercase();
            if !identity.title.trim().is_empty() {
                titles
                    .entry((repo_key.clone(), identity.number))
                    .or_insert_with(|| identity.title.clone());
            }
            for member in &identity.items {
                let member_repo = member
                    .item_key
                    .split_once('#')
                    .map(|(r, _)| r.to_ascii_lowercase())
                    .unwrap_or_else(|| repo_key.clone());
                let chosen = if !member.title.trim().is_empty() {
                    &member.title
                } else if !identity.title.trim().is_empty() {
                    &identity.title
                } else {
                    continue;
                };
                titles
                    .entry((member_repo, member.number))
                    .or_insert_with(|| chosen.clone());
            }
        }
    }

    titles
}

fn build_repo_project_index(state: &AppState) -> HashMap<String, String> {
    let mut by_repo: HashMap<String, String> = HashMap::new();
    let mut record = |project: &ProjectView| {
        let pid = project.project_id().into_owned();
        by_repo
            .entry(project.repository.to_ascii_lowercase())
            .or_insert_with(|| pid.clone());
        for repo in &project.repositories {
            by_repo
                .entry(repo.to_ascii_lowercase())
                .or_insert_with(|| pid.clone());
        }
    };
    for project in state.ordered_projects() {
        record(project);
    }
    for project in state.projects_full.values() {
        record(project);
    }
    by_repo
}

impl ScatterPlotData {
    pub(crate) fn from_statistics_with_state(
        statistics: &StatisticsView,
        state: &AppState,
    ) -> Self {
        let from_ms = parse_rfc3339_millis(&statistics.from).unwrap_or(0.0);
        let to_ms = parse_rfc3339_millis(&statistics.to).unwrap_or(from_ms + DAY_MS);
        let end_ms = to_ms - (to_ms.rem_euclid(DAY_MS)) + DAY_MS;
        let time_span = (end_ms - from_ms).max(DAY_MS);

        let durations: Vec<f64> = statistics
            .tasks
            .iter()
            .map(|t| (t.duration_millis as f64).max(MINUTE_MS))
            .collect();
        let axis = DurationAxis::from_durations(&durations);

        let titles = build_task_title_index(state);
        let project_by_repo = build_repo_project_index(state);

        let points: Vec<ScatterPoint> = statistics
            .tasks
            .iter()
            .map(|task| {
                let x_ms = parse_rfc3339_millis(&task.merged_at).unwrap_or(from_ms);
                let x_frac = ((x_ms - from_ms) / time_span).clamp(0.0, 1.0) as f32;
                let y_frac = axis.y_frac((task.duration_millis as f64).max(MINUTE_MS));
                let repo_lower = task.repository.to_ascii_lowercase();
                let title = titles.get(&(repo_lower.clone(), task.number)).cloned();
                let project_id = project_by_repo
                    .get(&repo_lower)
                    .cloned()
                    .or_else(|| state.project_for_repository(&task.repository));
                ScatterPoint {
                    x_frac,
                    y_frac,
                    repository: task.repository.clone(),
                    number: task.number,
                    title,
                    project_id,
                    merged_day_label: utc_day_label(&task.merged_at),
                    duration_label: span_label(task.duration_millis),
                }
            })
            .collect();

        let tick_labels: Vec<&'static str> = axis.ticks.iter().map(|&(_, lbl)| lbl).collect();
        let tick_fracs: Vec<f32> = axis.ticks.iter().map(|(ms, _)| axis.y_frac(*ms)).collect();
        let median_frac = statistics
            .median_millis
            .map(|m| axis.y_frac((m as f64).max(MINUTE_MS)));

        let days = ((end_ms - from_ms) / DAY_MS).ceil().max(1.0) as usize;
        let step_days = if days <= 8 { 1 } else { 7 };
        let mut day_labels = Vec::new();
        let mut cur = from_ms;
        while cur < end_ms {
            if let Some(dt) = chrono::DateTime::from_timestamp_millis(cur as i64) {
                day_labels.push(dt.format("%-d %b").to_string());
            }
            cur += (step_days as f64) * DAY_MS;
        }
        let x_indices = sampled_x_indices(day_labels.len(), 6);
        let x_labels = x_indices
            .into_iter()
            .filter_map(|idx| day_labels.get(idx).cloned())
            .collect();

        let tasks = &statistics.tasks;
        let multi_repo = tasks
            .first()
            .is_some_and(|first| tasks.iter().any(|t| t.repository != first.repository));

        Self {
            tick_labels,
            tick_fracs: Arc::from(tick_fracs),
            points: Arc::from(points),
            median_frac,
            x_labels,
            multi_repo,
        }
    }
}

/// Cached pre-parsed scatter plot data paired with its invalidation fingerprint.
#[derive(Clone, Debug)]
pub(crate) struct CachedScatterPlot {
    pub(crate) fingerprint: ScatterFingerprint,
    pub(crate) data: Arc<ScatterPlotData>,
}

// ---------------------------------------------------------------------------
// Interactive Daily Task Scatter Chart
// ---------------------------------------------------------------------------

pub(crate) fn scatter_point_px(x_frac: f32, y_frac: f32, w: f32, h: f32) -> [f32; 2] {
    let plot_w = (w - 2.0 * SCATTER_PAD_X).max(1.0);
    let plot_h = (h - SCATTER_PAD_TOP - SCATTER_PAD_BOTTOM).max(1.0);
    [
        SCATTER_PAD_X + x_frac * plot_w,
        SCATTER_PAD_TOP + (1.0 - y_frac) * plot_h,
    ]
}

fn hit_test_scatter(points: &[ScatterPoint], x: f32, y: f32, w: f32, h: f32) -> Option<usize> {
    if points.is_empty() || w <= 0.0 || h <= 0.0 {
        return None;
    }
    let max_sq = SCATTER_HIT_RADIUS * SCATTER_HIT_RADIUS;
    let mut best: Option<(usize, f32)> = None;
    for (idx, pt) in points.iter().enumerate() {
        let [cx, cy] = scatter_point_px(pt.x_frac, pt.y_frac, w, h);
        let dx = x - cx;
        let dy = y - cy;
        let dist_sq = dx * dx + dy * dy;
        if dist_sq <= max_sq && best.is_none_or(|(_, best_sq)| dist_sq <= best_sq) {
            best = Some((idx, dist_sq));
        }
    }
    best.map(|(idx, _)| idx)
}

pub(super) fn task_scatter_chart(
    state: &AppState,
    statistics: &StatisticsView,
    theme: &UsineTheme,
) -> El {
    let scatter = state.scatter_plot_data(statistics);
    let hover = &state.statistics.scatter_hover;
    let context_fp = ScatterContextFingerprint::from_state(state);
    let memo_version = (
        ScatterFingerprint::from_statistics(statistics, state.statistics.data_revision, context_fp),
        hover.identity(),
        theme_fingerprint(theme),
    );

    memo("stats-tasks-scatter", memo_version, || {
        let tick_fracs = Arc::clone(&scatter.tick_fracs);
        let base_points = Arc::clone(&scatter.points);
        let overlay_points = Arc::clone(&scatter.points);
        let move_points = Arc::clone(&scatter.points);
        let click_points = Arc::clone(&scatter.points);
        let median_frac = scatter.median_frac;
        let multi_repo = scatter.multi_repo;

        let grid_color = theme.colors.border_subtle;
        let median_color = theme.colors.accent.alpha(0.85);
        let dot_color = theme.colors.info;
        let halo_color = theme.colors.panel;
        let crosshair_color = theme.colors.border_strong.alpha(0.55);

        let base_canvas = canvas_with(move |[w, h], _| {
            let dash_est = if median_frac.is_some() {
                (w / 10.0).ceil().max(0.0) as usize
            } else {
                0
            };
            let mut shape =
                Shape::with_capacity(tick_fracs.len() + dash_est + base_points.len() * 2)
                    .view_box(w.max(1.0), h.max(1.0));
            let plot_h = (h - SCATTER_PAD_TOP - SCATTER_PAD_BOTTOM).max(1.0);

            for &tf in tick_fracs.iter() {
                let y = SCATTER_PAD_TOP + (1.0 - tf) * plot_h;
                shape = shape.rect([0.0, y - 0.5, w, 1.0], grid_color);
            }

            if let Some(mf) = median_frac {
                let y = SCATTER_PAD_TOP + (1.0 - mf) * plot_h;
                shape = push_dashed_hline(shape, [0.0, w], y, [6.0, 4.0], 1.6, median_color);
            }

            for pt in base_points.iter() {
                let [cx, cy] = scatter_point_px(pt.x_frac, pt.y_frac, w, h);
                shape = push_dot(shape, [cx, cy], 10.5, halo_color);
                shape = push_dot(shape, [cx, cy], 7.0, dot_color);
            }

            shape
        })
        .key("stats-scatter-canvas")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .cache();

        let hovered_read = Rc::clone(&hover.hovered);
        let overlay = canvas_with_live(&hover.rev, move |[w, h], _, mut shape| {
            shape = shape.view_box(w.max(1.0), h.max(1.0));
            let Some(idx) = hovered_read.get() else {
                return shape;
            };
            let Some(pt) = overlay_points.get(idx) else {
                return shape;
            };
            let [cx, cy] = scatter_point_px(pt.x_frac, pt.y_frac, w, h);
            shape = shape.rect([cx - 0.5, 0.0, 1.0, h], crosshair_color);
            shape = shape.rect([0.0, cy - 0.5, w, 1.0], crosshair_color);
            shape = push_dot(shape, [cx, cy], 16.0, dot_color.alpha(0.28));
            shape = push_dot(shape, [cx, cy], 11.0, halo_color);
            shape = push_dot(shape, [cx, cy], 8.0, dot_color);
            shape
        })
        .key("stats-scatter-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .a11y_hidden();

        let tooltip = floating_chart_tooltip("stats-scatter-tooltip", SCATTER_TIP_W, hover, theme);

        let hover_move = hover.clone();
        let hover_leave = hover.clone();
        let hover_click = hover.clone();

        let plot_wrap = el()
            .key("stats-scatter-plot-wrap")
            .grow(1.0)
            .min_w(0.0)
            .h(SCATTER_PLOT_H)
            .cursor(Cursor::Pointer)
            .on_pointer_move_local(move |_: &mut AppState, p, tx| {
                let hit = hit_test_scatter(&move_points, p.x, p.y, p.w, p.h);
                if let Some(idx) = hit
                    && let Some(pt) = move_points.get(idx)
                {
                    let [cx, cy] = scatter_point_px(pt.x_frac, pt.y_frac, p.w, p.h);
                    let pos = clamp_tooltip_pos(cx, cy, p.w, p.h, SCATTER_TIP_W, SCATTER_TIP_H);
                    let prev = hover_move.hovered.replace(Some(idx));
                    hover_move.tip_pos.set(pos);
                    hover_move.tip_opacity.set(1.0);
                    if prev != Some(idx) {
                        let line1 = if multi_repo {
                            format!("{} #{} · {}", pt.repository, pt.number, pt.duration_label)
                        } else {
                            format!("#{} · {}", pt.number, pt.duration_label)
                        };
                        let line2 = pt
                            .title
                            .as_deref()
                            .filter(|t| !t.trim().is_empty())
                            .unwrap_or(pt.repository.as_str());
                        let line3 = if pt.project_id.is_some() {
                            format!("Merged {} · Click to open", pt.merged_day_label)
                        } else {
                            format!("Merged {}", pt.merged_day_label)
                        };
                        hover_move.tip_line1.set(line1);
                        hover_move.tip_line2.set(line2);
                        hover_move.tip_line3.set(line3);
                        hover_move.rev.bump();
                    }
                } else {
                    hover_move.clear();
                }
                tx.live_only();
            })
            .on_hover_change(move |_: &mut AppState, inside, tx| {
                if !inside {
                    hover_leave.clear();
                }
                tx.live_only();
            })
            .on_background_press_tx(move |s: &mut AppState, tx| {
                let hit = match tx.press_point() {
                    Some(p) => hit_test_scatter(&click_points, p.x, p.y, p.w, p.h),
                    None => hover_click.hovered.get(),
                };
                if let Some(idx) = hit
                    && let Some(pt) = click_points.get(idx)
                    && let Some(project) = &pt.project_id
                {
                    hover_click.clear();
                    s.request_navigate(Route::TaskDetail {
                        project: project.clone(),
                        repository: pt.repository.clone(),
                        number: pt.number,
                    });
                    return;
                }
                tx.live_only();
            })
            .child(base_canvas)
            .child(overlay)
            .child(tooltip);

        // Y-axis tick labels (top to bottom).
        let mut y_labels = col()
            .w(48.0)
            .h(SCATTER_PLOT_H)
            .shrink_by(0.0)
            .justify_between()
            .py(4.0);
        for &label in scatter.tick_labels.iter().rev() {
            y_labels = y_labels.child(
                row().w_full().justify_end().child(
                    text(label)
                        .font(theme.tabular_xs())
                        .color(theme.colors.text_faint)
                        .single_line(),
                ),
            );
        }

        // X-axis day ticks across the window.
        let mut x_axis = row().w_full().pl(24.0).justify_between().center_y();
        for lbl in &scatter.x_labels {
            x_axis = x_axis.child(
                text(lbl.clone())
                    .font(theme.tabular_xs())
                    .color(theme.colors.text_faint)
                    .single_line(),
            );
        }

        // Header legend row with subtle interaction hint.
        let legend = row()
            .w_full()
            .justify_between()
            .flex_wrap()
            .gap(12.0)
            .center_y()
            .child(
                text("Hover dots to inspect · click to open task")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_faint),
            )
            .child(
                row()
                    .gap(12.0)
                    .center_y()
                    .child(
                        row()
                            .gap(4.0)
                            .center_y()
                            .child(
                                el().size(7.0, 7.0)
                                    .radius(999.0)
                                    .fill(theme.colors.info)
                                    .a11y_hidden(),
                            )
                            .child(
                                text("Completed task")
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.text_muted),
                            ),
                    )
                    .child(
                        row()
                            .gap(4.0)
                            .center_y()
                            .child(
                                el().size(12.0, 2.0)
                                    .radius(crate::theme::RADIUS_XXS)
                                    .fill(theme.colors.accent)
                                    .a11y_hidden(),
                            )
                            .child(
                                text("Median time")
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.text_muted),
                            ),
                    ),
            );

        col()
            .w_full()
            .gap(8.0)
            .child(legend)
            .child(row().w_full().gap(8.0).child(y_labels).child(plot_wrap))
            .child(x_axis)
    })
}
