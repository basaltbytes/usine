use super::*;
use crate::theme::tone_border;
use crate::ui::components::compact_empty_state;

pub(super) fn render_virtual_item(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    document: &ReaderDocument,
    item: &TranscriptVirtualItem,
    compact: bool,
) -> El {
    let theme = &state.theme;
    let scope_tag = if compact { "drawer" } else { "workspace" };
    let run_id = detail.run.id.as_str();

    match item {
        TranscriptVirtualItem::ErrorBanner { row_key } => {
            let err_text = run_state
                .github_changes_error
                .as_deref()
                .unwrap_or_default();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, err_text, || {
                col().w_full().child(
                    text(format!("GitHub changes not loaded: {err_text}"))
                        .key(row_key.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_muted)
                        .wrap()
                        .w_full(),
                )
            })
        }
        TranscriptVirtualItem::ChapterHeader {
            row_key,
            chapter_idx,
            has_top_divider,
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(48.0);
            };
            let mut hasher = DefaultHasher::new();
            compact.hash(&mut hasher);
            has_top_divider.hash(&mut hasher);
            chapter.attempt_id.hash(&mut hasher);
            chapter.attempt_number.hash(&mut hasher);
            chapter.state_label.hash(&mut hasher);
            chapter.live.hash(&mut hasher);
            chapter.span_ms.hash(&mut hasher);
            chapter.started_at.hash(&mut hasher);
            chapter.ended_at.hash(&mut hasher);
            hash_sessions(chapter, &mut hasher);
            if let ChapterParent::Model(model) = &chapter.parent_info {
                model.hash(&mut hasher);
            }
            for (agent, brain) in agent_brains(chapter) {
                (agent, &brain.harness, brain.model_and_options()).hash(&mut hasher);
            }
            if let Some(attempt) = &chapter.attempt {
                attempt.worker.hash(&mut hasher);
                attempt.start.as_ref().map(|s| s.label()).hash(&mut hasher);
                attempt.reattached_at.hash(&mut hasher);
                attempt.reattached_line.hash(&mut hasher);
                attempt.operator_intervened.hash(&mut hasher);
                (attempt.task != detail.run.task).hash(&mut hasher);
            }
            state.capabilities_revision.hash(&mut hasher);
            state.live_clocks.width_revision().hash(&mut hasher);
            if !compact {
                for sess in &chapter.sessions {
                    if sess.session.is_child()
                        && let Some(sid) = sess.session.id()
                    {
                        let dkey = format!("child-prompt:{}:{sid}", chapter.attempt_id);
                        disclosure_tag(
                            run_state
                                .disclosures
                                .get(&dkey)
                                .copied()
                                .unwrap_or(DisclosureState::Closed),
                        )
                        .hash(&mut hasher);
                    }
                }
                let task_key = format!("attempt-task:{}", chapter.attempt_id);
                disclosure_tag(
                    run_state
                        .disclosures
                        .get(&task_key)
                        .copied()
                        .unwrap_or(DisclosureState::Closed),
                )
                .hash(&mut hasher);
            }
            let rev = hasher.finish();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, rev, || {
                col().w_full().child(chapter_header_el(
                    state,
                    detail,
                    run_state,
                    chapter,
                    compact,
                    *has_top_divider,
                    theme,
                ))
            })
        }
        TranscriptVirtualItem::SessionFilterBanner {
            row_key,
            chapter_idx,
            session_key,
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(36.0);
            };
            let session_label = chapter
                .sessions
                .iter()
                .find(|s| s.key == *session_key)
                .map(session_display_name)
                .unwrap_or_else(|| "Session".to_owned());
            let aid = chapter.attempt_id.clone();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(
                memo_id,
                (
                    chapter.attempt_id.as_str(),
                    session_key.as_str(),
                    session_label.as_str(),
                ),
                || {
                    col().w_full().child(
                        row()
                            .key(row_key.clone())
                            .w_full()
                            .px(8.0)
                            .py(6.0)
                            .gap(8.0)
                            .center_y()
                            .justify_between()
                            .radius(theme.kit.radius.sm)
                            .fill(theme.colors.accent.alpha(0.10))
                            .border(1.0, tone_border(theme.colors.accent))
                            .child(
                                text(format!("Filtered to session: {session_label}"))
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.text),
                            )
                            .child(
                                Button::new("Show all in attempt")
                                    .variant(ButtonVariant::GhostMuted)
                                    .control_size(ControlSize::Small)
                                    .on_press(move |s: &mut AppState| {
                                        if let Some(rs) = s.active_run.as_mut() {
                                            rs.selection = Some(OutlineSelection::Attempt {
                                                attempt_id: aid.clone(),
                                                anchor: None,
                                            });
                                        }
                                    })
                                    .build(&theme.kit)
                                    .key(format!("session-filter-clear-{}", chapter.attempt_id)),
                            ),
                    )
                },
            )
        }
        TranscriptVirtualItem::LoadEarlier {
            row_key,
            attempt_id,
            before,
        } => {
            let rid = detail.run.id.clone();
            let aid = attempt_id.clone();
            let before_seq = *before;
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, (attempt_id.as_str(), before_seq, compact), || {
                col().w_full().child(
                    row().key(row_key.clone()).w_full().justify_center().child(
                        Button::new("Load earlier transcript")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Neutral)
                            .control_size(if compact {
                                ControlSize::Small
                            } else {
                                ControlSize::Regular
                            })
                            .on_press(move |s: &mut AppState| {
                                s.send(AppCommand::LoadEarlierTranscript {
                                    run_id: rid.clone(),
                                    attempt_id: aid.clone(),
                                    before: before_seq,
                                });
                            })
                            .build(&theme.kit)
                            .key(format!("load-earlier-{attempt_id}")),
                    ),
                )
            })
        }
        TranscriptVirtualItem::EmptyChapter {
            row_key,
            attempt_id,
        } => {
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, attempt_id.as_str(), || {
                col()
                    .w_full()
                    .child(compact_empty_state("No activity recorded", theme).key(row_key.clone()))
            })
        }
        TranscriptVirtualItem::Row {
            row_key,
            chapter_idx,
            row_idx,
            changed_speaker,
            is_last_overall,
            is_live_tail,
            chapter_live,
            ..
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(64.0);
            };
            let Some(row_item) = chapter.rows.get(*row_idx) else {
                return el().w_full().h(64.0);
            };
            let build_row = || {
                let inner = render_chapter_row(
                    state,
                    detail,
                    run_state,
                    chapter,
                    row_item,
                    changed_speaker.as_deref(),
                    *is_last_overall,
                    *is_live_tail,
                    compact,
                    theme,
                );
                let mut wrapped = col().w_full().child(inner);
                if matches!(row_item, ChapterRow::Burst { .. }) {
                    wrapped = wrapped.fold_glide(Spring::new(0.18, 0.0));
                }
                if *chapter_live && !matches!(row_item, ChapterRow::Burst { .. }) {
                    wrapped = wrapped.arrives_whole();
                }
                wrapped
            };

            // Bypass memoization on the single active streaming tail message so live token deltas
            // render immediately without hashing growing Markdown buffers.
            if *is_live_tail && matches!(row_item, ChapterRow::Message { .. }) {
                return build_row();
            }

            let rev = chapter_row_memo_version(
                state,
                detail,
                run_state,
                chapter,
                row_item,
                changed_speaker.as_deref(),
                *is_last_overall,
                *is_live_tail,
                *chapter_live,
                compact,
            );
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, rev, build_row)
        }
        TranscriptVirtualItem::LiveActivity { chapter_idx, .. } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(64.0);
            };
            col()
                .w_full()
                .child(current_activity_el(chapter, state, theme))
                .arrives_whole()
        }
    }
}
