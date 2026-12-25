//! The device tokens of the remote connections, in the secret store. Every read, write, move, and
//! removal of one is here. A token is stored with the origin of the server that issued it, and
//! goes to no other server, whatever origin `config.json` gives its connection later.

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use zeroize::Zeroizing;

use crate::commands::{BackendEvent, ServerPhase};
use crate::config::{MovedConnection, normalize_origin, same_origin};
use crate::keychain::{SecretStore, SecretStoreError};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::computer::IdChanges;
use crate::runtime::connections::ActiveTarget;

/// The JSON value of a secret-store item. An item of another form, such as the token alone, is never
/// used, and stays until a sign-in replaces it or its connection is removed.
#[derive(Serialize, Deserialize)]
struct StoredToken {
    /// The server that issued the token.
    origin: String,
    token: String,
    /// The changes that `computer-ids.json` doesn't have yet, while one is for the connection. The
    /// connection would get another ID after the next start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    computer_ids: Option<IdChanges>,
}

fn key(connection_id: &str) -> String {
    format!("connection:{connection_id}")
}

impl RuntimeActor {
    /// Returns the token to sign in to `origin` with as connection `id`, if there is one.
    pub(super) fn saved_remote_token(&mut self, id: &str, origin: &str) -> Option<String> {
        if self.secret_store.status().is_available() {
            self.snapshot.phase = ServerPhase::CheckingSavedSignIn;
            self.emit_snapshot();
        }
        match self.token_for(id, origin) {
            Ok(token) => token,
            Err(err) => {
                warn!(connection_id = %id, error = %err, "Failed to read remote token from secret store");
                self.emit_connections_updated();
                None
            }
        }
    }

    /// Stores the token that `origin` issued as the one of connection `id`.
    pub(super) fn store_token(
        &self,
        id: &str,
        origin: &str,
        token: &str,
    ) -> Result<(), SecretStoreError> {
        let stored = StoredToken {
            origin: normalize_origin(origin),
            token: token.to_owned(),
            computer_ids: self.computers.unsaved_ids(id),
        };
        let secret = serde_json::to_string(&stored)
            .map(Zeroizing::new)
            .map_err(|err| SecretStoreError::Backend(err.to_string()))?;
        self.with_store(|store| store.set(&key(id), &secret))
    }

    /// Forgets the token of the running connection, also one from the command line. A stored token
    /// that another server issued stays.
    pub(super) fn forget_active_token(&mut self) {
        let ActiveTarget::Remote {
            connection_id,
            origin,
            cli_token,
            ..
        } = &mut self.active_target
        else {
            return;
        };
        *cli_token = None;
        let (id, origin) = (connection_id.clone(), origin.clone());
        self.computers.mark_stale();
        let Some(id) = id else {
            return;
        };
        match self.stored_token(&id) {
            Ok(Some(stored)) if !same_origin(&stored.origin, &origin) => {}
            _ => self.delete_token(&id),
        }
    }

    /// Deletes the token of connection `id`, which was removed from the file, unless the file has
    /// another entry with this ID for the server that issued it.
    pub(super) fn forget_removed_token(&self, id: &str) {
        let others = self.config.origins_of(id);
        let used = !others.is_empty()
            && self.stored_token(id).is_ok_and(|stored| {
                stored.is_some_and(|stored| others.iter().any(|o| same_origin(o, &stored.origin)))
            });
        if !used {
            self.delete_token(id);
        }
    }

    /// Moves the tokens and the computer IDs of connections that got another ID in the file.
    pub(super) fn follow_moved(&mut self, moved: &[MovedConnection]) {
        // Two connections can swap their IDs, so this reads every token before it writes one.
        let mut moves = Vec::new();
        for MovedConnection { id, origin, to } in moved {
            match self.token_for(id, origin) {
                Ok(Some(token)) => moves.push((id, to, origin, token)),
                Ok(None) => {}
                Err(err) => {
                    warn!(connection_id = %id, error = %err, "Failed to read the token of an edited connection");
                }
            }
        }
        // A token takes along the changes of computer IDs that can't be saved.
        self.computers.follow(moved);
        let mut done = Vec::new();
        for (from, to, origin, token) in &moves {
            match self.store_token(to, origin, token) {
                Ok(()) => {
                    info!(connection_id = %to, old_id = %from, "Moved a sign-in to the new ID of its connection");
                    done.push(*from);
                }
                Err(err) => {
                    warn!(connection_id = %to, old_id = %from, error = %err, "Failed to move a sign-in to a new ID");
                    self.sink.emit(BackendEvent::ActionFinished {
                        label: "Keep the sign-in of a connection with a new ID".to_owned(),
                        error: Some(format!("{err}. Sign in again.")),
                    });
                }
            }
        }
        for from in done {
            if !moves.iter().any(|(_, to, ..)| *to == from) {
                self.delete_token(from);
            }
        }
        self.update_kept_ids();
    }

    /// Gives the sign-ins that keep unsaved computer IDs the changes since. An earlier edit would
    /// otherwise bring back a name that a later one replaced.
    fn update_kept_ids(&self) {
        for connection in &self.config.values().connections {
            let id = &connection.id;
            let Some(changes) = self.computers.unsaved_ids(id) else {
                continue;
            };
            let updated = match self.stored_token(id) {
                Ok(Some(stored))
                    if stored
                        .computer_ids
                        .as_ref()
                        .is_some_and(|kept| *kept != changes) =>
                {
                    self.store_token(id, &stored.origin, &stored.token)
                }
                Ok(_) => Ok(()),
                Err(error) => Err(error),
            };
            if let Err(error) = updated {
                warn!(connection_id = %id, %error, "A sign-in keeps old changes of this computer's IDs");
            }
        }
    }

    /// Returns the token of connection `id` if `origin` issued it. Also gives the connection the
    /// computer ID that the sign-in keeps.
    pub(super) fn token_for(
        &mut self,
        id: &str,
        origin: &str,
    ) -> Result<Option<String>, SecretStoreError> {
        let stored = self.stored_token(id)?;
        let issued_here = |stored: &StoredToken| same_origin(&stored.origin, origin);
        if stored.as_ref().is_some_and(|stored| !issued_here(stored)) {
            info!(connection_id = %id, "Not using a saved token, because another server issued it");
        }
        let Some(stored) = stored.filter(issued_here) else {
            return Ok(None);
        };
        // The sign-in forgets the changes once they're saved, so that it can't undo a later one.
        if let Some(changes) = &stored.computer_ids
            && self.computers.restore_ids(id, changes)
            && let Err(error) = self.store_token(id, origin, &stored.token)
        {
            warn!(connection_id = %id, %error, "A sign-in still keeps the saved ID of this computer");
        }
        Ok(Some(stored.token))
    }

    fn stored_token(&self, id: &str) -> Result<Option<StoredToken>, SecretStoreError> {
        let secret = self.with_store(|store| store.get(&key(id)))?;
        let Some(secret) = secret.map(Zeroizing::new) else {
            return Ok(None);
        };
        let stored = serde_json::from_str(&secret).ok();
        if stored.is_none() {
            info!(connection_id = %id, "Not using a saved token, because its server is unknown");
        }
        Ok(stored)
    }

    fn delete_token(&self, id: &str) {
        self.computers.mark_stale();
        if let Err(err) = self.with_store(|store| store.delete(&key(id))) {
            warn!(connection_id = %id, error = %err, "Failed to delete remote token from secret store");
        }
    }

    /// Emits `ConnectionsUpdated` when the secret store turns out to be unavailable during `run`.
    fn with_store<T>(&self, run: impl FnOnce(&dyn SecretStore) -> T) -> T {
        let was_available = self.secret_store.status().is_available();
        let result = run(self.secret_store.as_ref());
        if was_available && !self.secret_store.status().is_available() {
            self.emit_connections_updated();
        }
        result
    }
}
