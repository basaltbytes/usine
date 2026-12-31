use super::*;

impl RuntimeActor {
    pub(in crate::runtime) async fn handle_internal(
        &mut self,
        event: InternalEvent,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        let current = self.current_gen();
        match event {
            InternalEvent::Computer(event) => self.on_computer_event(event),
            InternalEvent::SseNotice { generation, notice } if generation == current => {
                self.handle_change_notice(notice);
            }
            InternalEvent::SseConnected {
                generation,
                connected,
            } if generation == current => {
                self.sink
                    .emit(BackendEvent::SseConnectionChanged(connected));
                self.refreshes.freshness.connected(connected);
                if !connected {
                    self.overview_loaded = false;
                    self.had_sse_disconnect = true;
                } else {
                    self.retry_ended_link();
                    if self.had_sse_disconnect {
                        self.had_sse_disconnect = false;
                        self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                    }
                }
            }
            InternalEvent::RestartDue { generation } if generation == current => {
                let attempt = self.snapshot.restart_attempt;
                info!(attempt, "Running the scheduled boot after its delay");
                return self.boot_loop(attempt, cmd_rx).await;
            }
            InternalEvent::RunSeqObserved {
                generation,
                run_id,
                max_seq,
            } if generation.is_current(current) => {
                if self.active_view.run_id.as_deref() == Some(run_id.as_str()) {
                    self.active_view.run_last_seq =
                        self.active_view.run_last_seq.max(Some(max_seq));
                }
            }
            InternalEvent::ConversationFetched {
                generation,
                conversation_id,
                detail,
                events,
            } if generation == current => {
                if self.active_view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    self.sink.emit(match detail {
                        Ok(view) => BackendEvent::ConversationLoaded(*view),
                        Err(error) => BackendEvent::ConversationLoadFailed {
                            conversation_id: conversation_id.clone(),
                            error,
                        },
                    });
                    if let Some((evs, next)) = events {
                        self.active_view.conversation_next_event =
                            self.active_view.conversation_next_event.max(next);
                        self.sink.emit(BackendEvent::ConversationEventsLoaded {
                            conversation_id,
                            events: evs,
                            next,
                        });
                    }
                } else {
                    debug!(
                        conversation_id = %conversation_id,
                        active = ?self.active_view.conversation_id,
                        "Dropped stale conversation fetch for non-active thread"
                    );
                }
            }
            InternalEvent::RefreshAfterWrite {
                family,
                generation,
                plan,
            } => {
                if generation != current {
                    info!(
                        family,
                        generation,
                        current,
                        ?plan,
                        "Dropped stale post-write refresh"
                    );
                } else if self.client.is_none() {
                    info!(
                        family,
                        generation,
                        ?plan,
                        "Skipped post-write refresh while offline"
                    );
                } else {
                    let view = &self.active_view;
                    info!(family, generation, ?plan, board = view.board_or_tasks_open,
                        project = ?view.project, task = view.task.is_some(), run = ?view.run_id,
                        loops = view.loops_open, setup = view.setup_open,
                        configuration = ?view.config_section, conversation = view.conversation_id.is_some(),
                        "Dispatching post-write refresh for active views");
                    self.refreshes.freshness.after_write(&plan);
                    self.dispatch_refresh_plan(plan, RefreshSource::AfterWrite);
                }
            }
            InternalEvent::ConversationSelected {
                generation,
                conversation_id,
            } if generation == current => {
                self.active_view.conversation_id = Some(conversation_id);
                self.active_view.conversation_next_event = 0;
            }
            InternalEvent::MemberUpgraded { generation, login } if generation == current => {
                self.bootstrap_member_absent = false;
                let changed = self.snapshot.member_login.as_deref() != Some(login.as_str());
                self.snapshot.member_login = Some(login);
                self.emit_snapshot();
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                if changed && let Some(client) = self.client.clone() {
                    self.seen_initial_sse_reset = false;
                    self.start_sse_stream(current, client);
                }
            }
            InternalEvent::BootstrapMemberAbsent { generation } if generation == current => {
                self.bootstrap_member_absent = true;
            }
            InternalEvent::ProviderLoginsActive { generation, active } if generation == current => {
                self.provider_login_polling = active;
            }
            InternalEvent::TaskFetched {
                generation,
                requested,
                read,
                task,
                source,
            } if generation.is_current(current) => {
                self.on_task_fetched(requested, read, task, source);
            }
            InternalEvent::SetupActivated { generation } if generation == current => {
                self.bootstrap_member_absent = false;
                self.dispatch_refresh_plan(
                    RefreshPlan {
                        session: true,
                        overview_shell: true,
                        attention: true,
                        desk: true,
                        capabilities: true,
                        plugin_operations: true,
                        agents: true,
                        conversation_status: true,
                        conversations: true,
                        unread: true,
                        setup: true,
                        ..Default::default()
                    },
                    RefreshSource::AfterWrite,
                );
            }
            InternalEvent::WalkthroughReviewSaveDone {
                generation,
                run_id,
                name,
            } if generation == current => {
                self.on_walkthrough_review_save_done(run_id, name);
            }
            InternalEvent::RefreshSlotDone {
                generation,
                slot,
                success,
            } if generation.is_current(current) => {
                if !success {
                    self.refreshes.freshness.forget(&slot);
                }
                self.on_refresh_slot_done(slot);
            }
            InternalEvent::OverviewFetched {
                generation,
                needs_setup,
                full,
            } if generation == current => {
                if full {
                    self.overview_loaded = true;
                }
                if let Some(reads) = self.initial_reads.take() {
                    if needs_setup {
                        self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                    } else if reads == InitialReads::AfterOverview {
                        self.load_instance_details();
                    }
                }
            }
            InternalEvent::OwnerAvatarDone { owner_key } => {
                self.in_flight_avatars.remove(&owner_key);
            }
            InternalEvent::SignedOutComplete {
                generation,
                error,
                disconnect_remote,
                disconnected,
            } if generation == current => {
                if disconnected {
                    self.disconnect_active();
                    self.snapshot.member_login = None;
                    self.stop_sse_nowait();
                    self.clear_in_flight_review_saves();
                    self.clear_refresh_state();
                    self.sink.emit(BackendEvent::SseConnectionChanged(false));
                    self.sink.emit(BackendEvent::CurrentDeviceTokenLoaded(None));
                    if disconnect_remote {
                        self.client = None;
                        self.snapshot.phase = ServerPhase::Idle;
                    }
                    self.emit_snapshot();
                }
                self.sink.emit(BackendEvent::SignedOut {
                    error,
                    disconnected,
                });
            }
            InternalEvent::ConfigWriteDone { generation } if generation == current => {
                self.config_save_in_flight = self.config_save_in_flight.saturating_sub(1);
                info!(
                    generation,
                    remaining = self.config_save_in_flight,
                    "Released configuration write"
                );
            }
            InternalEvent::RemoteUnauthorized {
                generation,
                message,
            } if generation == current => {
                self.handle_remote_unauthorized(message);
            }
            InternalEvent::VersionMismatch {
                generation,
                server,
                client,
            } if generation == current => {
                let signed_in = self.client.clone();
                self.handle_version_mismatch(server, client, signed_in.as_deref());
            }
            InternalEvent::InstanceUpgradeStep { generation, step } if generation == current => {
                return self.on_instance_upgrade_step(step, cmd_rx).await;
            }
            InternalEvent::InstanceUpgradeStep { generation, step } => {
                info!(
                    generation,
                    current,
                    ?step,
                    "Dropped a step of an instance upgrade, because the app has connected again since"
                );
            }
            InternalEvent::IncomingCallbackUrl { generation, url } if generation == current => {
                self.handle_incoming_url(url.into_inner());
            }
            InternalEvent::BrowserAuthPrepared {
                generation,
                seq,
                prepared,
            } if generation == current => {
                self.on_browser_auth_prepared(seq, *prepared);
            }
            InternalEvent::BrowserAuthExchanged {
                generation,
                seq,
                exchanged,
            } if generation == current => {
                return self
                    .on_browser_auth_exchanged(seq, *exchanged, cmd_rx)
                    .await;
            }
            InternalEvent::SetupManifestPrepared {
                generation,
                seq,
                result,
            } if generation == current => {
                self.on_setup_manifest_prepared(seq, result);
            }
            InternalEvent::SetupStateObserved {
                generation,
                tag,
                can_activate,
                runtime_running,
            } if generation == current => {
                if can_activate && runtime_running == Some(true) {
                    self.navigate_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                }
                self.on_setup_state_observed(tag);
            }
            _ => {
                debug!("Ignoring stale internal event from previous generation");
            }
        }
        true
    }
}
