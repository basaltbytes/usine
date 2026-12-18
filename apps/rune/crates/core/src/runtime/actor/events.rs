use super::*;

impl RuntimeActor {
    pub(super) async fn handle_internal(
        &mut self,
        event: InternalEvent,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        let current = self.current_gen();
        match event {
            InternalEvent::SseNotice { generation, notice } if generation == current => {
                self.handle_change_notice(notice);
            }
            InternalEvent::SseConnected {
                generation,
                connected,
            } if generation == current => {
                self.sink
                    .emit(BackendEvent::SseConnectionChanged(connected));
                if !connected {
                    self.had_sse_disconnect = true;
                } else if self.had_sse_disconnect {
                    self.had_sse_disconnect = false;
                    self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                }
            }
            InternalEvent::RestartDue { generation } if generation == current => {
                let attempt = self.snapshot.restart_attempt;
                info!(attempt, "Executing scheduled server restart after backoff");
                return self.boot_loop(attempt, cmd_rx).await;
            }
            InternalEvent::RunSeqObserved {
                generation,
                run_id,
                max_seq,
            } if generation == current => {
                if self.active_view.run_id.as_deref() == Some(run_id.as_str()) {
                    self.active_view.run_last_seq = self.active_view.run_last_seq.max(max_seq);
                }
            }
            InternalEvent::ConversationFetched {
                generation,
                conversation_id,
                detail,
                events,
            } if generation == current => {
                if self.active_view.conversation_id.as_deref() == Some(conversation_id.as_str()) {
                    if let Some(view) = detail {
                        self.sink.emit(BackendEvent::ConversationLoaded(*view));
                    }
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
            InternalEvent::RefreshUnread { generation } if generation == current => {
                self.dispatch_refresh_slot(RefreshSlot::UnreadConversations, SlotOptions::default());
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
            InternalEvent::TaskCanonicalized {
                generation,
                requested,
                canonical,
            } if generation == current => {
                if self.active_view.task.as_ref() == Some(&requested) {
                    self.active_view.task = Some(canonical);
                }
            }
            InternalEvent::SetupActivated { generation } if generation == current => {
                self.bootstrap_member_absent = false;
                self.dispatch_refresh_slot(RefreshSlot::Session, SlotOptions::default());
                self.dispatch_refresh_slot(
                    RefreshSlot::Overview,
                    SlotOptions {
                        overview_full: true,
                        upgrade_member_if_ready: true,
                        ..SlotOptions::default()
                    },
                );
                self.dispatch_refresh_slot(RefreshSlot::Desk, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Capabilities, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::PluginOperations, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::ConversationStatus, SlotOptions::default());
                self.dispatch_refresh_slot(RefreshSlot::Conversations, SlotOptions::default());
            }
            InternalEvent::WalkthroughReviewSaveDone {
                generation,
                run_id,
                name,
            } if generation == current => {
                self.on_walkthrough_review_save_done(run_id, name);
            }
            InternalEvent::RefreshSlotDone { generation, slot } if generation == current => {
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
                if self.initial_load_pending {
                    self.initial_load_pending = false;
                    if needs_setup {
                        self.dispatch_refresh_slot(RefreshSlot::Setup, SlotOptions::default());
                    } else {
                        self.dispatch_refresh_slot(
                            RefreshSlot::Capabilities,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(
                            RefreshSlot::PluginOperations,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(RefreshSlot::Agents, SlotOptions::default());
                        self.dispatch_refresh_slot(
                            RefreshSlot::ConversationStatus,
                            SlotOptions::default(),
                        );
                        self.dispatch_refresh_slot(
                            RefreshSlot::Conversations,
                            SlotOptions::default(),
                        );
                    }
                }
            }
            InternalEvent::OwnerAvatarDone { owner_key } => {
                self.in_flight_avatars.remove(&owner_key);
            }
            InternalEvent::UpdateChannelPersisted(channel) => {
                self.persisted.update_channel = Some(channel);
            }
            InternalEvent::SignedOutComplete {
                generation,
                error,
                disconnect_remote,
                disconnected,
            } if generation == current => {
                if disconnected {
                    self.delete_active_remote_keychain_token();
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
            }
            InternalEvent::RemoteUnauthorized { generation, message } if generation == current => {
                self.handle_remote_unauthorized(message);
            }
            InternalEvent::VersionMismatch {
                generation,
                server,
                client,
            } if generation == current => {
                self.handle_version_mismatch(server, client);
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
            InternalEvent::SetupStateObserved { generation, tag } if generation == current => {
                self.on_setup_state_observed(tag);
            }
            _ => {
                debug!("Ignoring stale internal event from previous generation");
            }
        }
        true
    }

}
