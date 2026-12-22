//! The device tokens of the remote connections, in the secret store. Every read, write, move, and
//! removal of one is here. A token is stored with the origin of the server that issued it, and
//! goes to no other server, whatever origin `config.json` gives its connection later.

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use zeroize::Zeroizing;

use crate::commands::ServerPhase;
use crate::config::{LeftConnection, normalize_origin, same_origin};
use crate::keychain::{SecretStore, SecretStoreError};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::connections::ActiveTarget;

/// The JSON value of a secret-store item. Earlier versions stored the token alone.
#[derive(Serialize, Deserialize)]
struct StoredToken {
    /// The server that issued the token.
    origin: String,
    token: String,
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
        };
        let secret = serde_json::to_string(&stored)
            .map(Zeroizing::new)
            .map_err(|err| SecretStoreError::Backend(err.to_string()))?;
        self.with_store(|store| store.set(&key(id), &secret))
    }

    /// Deletes the token of the running connection, unless another server issued it.
    pub(super) fn forget_active_token(&self) {
        let ActiveTarget::Remote {
            connection_id: Some(id),
            origin,
            ..
        } = &self.active_target
        else {
            return;
        };
        match self.stored_token(id, origin) {
            Ok(Some(stored)) if !same_origin(&stored.origin, origin) => {}
            _ => self.delete_token(id),
        }
    }

    /// Deletes the token of connection `id` to `origin`, which was removed from the file, unless
    /// the file has another entry with this ID for the server that issued it.
    pub(super) fn forget_removed_token(&self, id: &str, origin: &str) {
        let others = self.config.origins_of(id);
        let used = !others.is_empty()
            && self.stored_token(id, origin).is_ok_and(|stored| {
                stored.is_some_and(|stored| others.iter().any(|o| same_origin(o, &stored.origin)))
            });
        if !used {
            self.delete_token(id);
        }
    }

    /// Moves the tokens of connections that got another ID in the file.
    pub(super) fn follow_left_connections(&self, left: &[LeftConnection]) {
        // Two connections can swap their IDs, so this reads every token before it writes one. The
        // read also binds a token of an earlier version to the origin its connection had until now.
        let mut moves = Vec::new();
        for LeftConnection { id, origin, to } in left {
            match (self.token_for(id, origin), to) {
                (Ok(Some(token)), Some(to)) => moves.push((id, to, origin, token)),
                (Ok(_), _) => {}
                (Err(err), _) => {
                    warn!(connection_id = %id, error = %err, "Failed to read the token of an edited connection");
                }
            }
        }
        let mut moved = Vec::new();
        for (from, to, origin, token) in &moves {
            match self.store_token(to, origin, token) {
                Ok(()) => {
                    info!(connection_id = %to, old_id = %from, "Moved a sign-in to the new ID of its connection");
                    moved.push(*from);
                }
                Err(err) => {
                    warn!(connection_id = %to, old_id = %from, error = %err, "Failed to move a sign-in to a new ID");
                }
            }
        }
        for from in moved {
            if !moves.iter().any(|(_, to, ..)| *to == from) {
                self.delete_token(from);
            }
        }
    }

    fn token_for(&self, id: &str, origin: &str) -> Result<Option<String>, SecretStoreError> {
        let stored = self.stored_token(id, origin)?;
        let issued_here = |stored: &StoredToken| same_origin(&stored.origin, origin);
        if stored.as_ref().is_some_and(|stored| !issued_here(stored)) {
            info!(connection_id = %id, "Not using a saved token, because another server issued it");
        }
        Ok(stored.filter(issued_here).map(|stored| stored.token))
    }

    /// Reads the item of connection `id`. One that an earlier version stored doesn't say who
    /// issued the token, so this binds it to `origin`, the server of the connection at this moment.
    fn stored_token(
        &self,
        id: &str,
        origin: &str,
    ) -> Result<Option<StoredToken>, SecretStoreError> {
        let secret = self.with_store(|store| store.get(&key(id)))?;
        let Some(secret) = secret.map(Zeroizing::new).filter(|s| !s.trim().is_empty()) else {
            return Ok(None);
        };
        if let Ok(stored) = serde_json::from_str::<StoredToken>(&secret) {
            return Ok(Some(stored));
        }
        let names_a_server = same_origin(origin, origin);
        if !names_a_server || secret.starts_with('{') {
            warn!(connection_id = %id, "Not using a saved token, because its server is unknown");
            return Ok(None);
        }
        // Without this write, a later edit of the origin could bind the token to another server.
        self.store_token(id, origin, &secret)?;
        info!(connection_id = %id, "Bound the token of an earlier version to its server");
        Ok(Some(StoredToken {
            origin: origin.to_owned(),
            token: secret.to_string(),
        }))
    }

    fn delete_token(&self, id: &str) {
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
