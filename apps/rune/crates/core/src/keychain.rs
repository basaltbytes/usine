//! OS keychain token storage and testable secret-store seams.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{debug, warn};
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
mod macos;

/// OS keychain service identifier shared by desktop builds.
pub const KEYCHAIN_SERVICE: &str = "dev.usine.desktop";

/// User-facing notice shown when the OS keychain is unavailable.
pub const KEYCHAIN_UNAVAILABLE_NOTICE: &str =
    "Usine can’t access your keychain. You’ll need to sign in at each launch.";

const PROBE_KEY: &str = "__usine_probe__";

/// Availability state of the platform OS keychain.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum KeychainStatus {
    /// OS keychain is accessible and persists secrets across launches.
    Available,
    /// OS keychain cannot be accessed; secrets remain in process memory only.
    Unavailable(String),
}

impl KeychainStatus {
    /// Returns `true` when the OS keychain is available for persistent storage.
    pub fn is_available(&self) -> bool {
        matches!(self, Self::Available)
    }

    /// Returns a user-facing notice explaining that sign-in is required at each launch when the
    /// keychain is unavailable.
    pub fn notice(&self) -> Option<&str> {
        match self {
            Self::Available => None,
            Self::Unavailable(_) => Some(KEYCHAIN_UNAVAILABLE_NOTICE),
        }
    }

    /// Returns the underlying platform diagnostic reason when the keychain is unavailable.
    pub fn reason(&self) -> Option<&str> {
        match self {
            Self::Available => None,
            Self::Unavailable(reason) => Some(reason.as_str()),
        }
    }
}

/// Errors returned by a [`SecretStore`] operation.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum SecretStoreError {
    /// The OS keychain cannot be accessed.
    #[error("OS keychain unavailable: {0}")]
    Unavailable(String),
    /// An unexpected keychain backend failure occurred.
    #[error("keychain backend error: {0}")]
    Backend(String),
}

/// Abstract secret storage for remote bearer tokens.
pub trait SecretStore: Send + Sync {
    /// Returns the current availability status of persistent secret storage.
    fn status(&self) -> KeychainStatus;

    /// Retrieves the secret stored under `key`, returning `Ok(None)` when absent.
    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError>;

    /// Stores `secret` under `key`, replacing any existing value.
    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError>;

    /// Removes the secret stored under `key`, succeeding if no entry exists.
    fn delete(&self, key: &str) -> Result<(), SecretStoreError>;
}

impl<T: SecretStore + ?Sized> SecretStore for Arc<T> {
    fn status(&self) -> KeychainStatus {
        (**self).status()
    }

    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        (**self).get(key)
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError> {
        (**self).set(key, secret)
    }

    fn delete(&self, key: &str) -> Result<(), SecretStoreError> {
        (**self).delete(key)
    }
}

trait KeychainBackend: Send + Sync {
    fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error>;
    fn set(&self, service: &str, key: &str, secret: &str) -> Result<(), keyring::Error>;
    fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error>;
}

struct SystemKeyringBackend;

impl KeychainBackend for SystemKeyringBackend {
    fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error> {
        let entry = keyring::Entry::new(service, key)?;
        entry.get_password()
    }

    fn set(&self, service: &str, key: &str, secret: &str) -> Result<(), keyring::Error> {
        #[cfg(target_os = "macos")]
        return macos::save_token(service, key, secret);

        #[cfg(not(target_os = "macos"))]
        keyring::Entry::new(service, key)?.set_password(secret)
    }

    fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error> {
        let entry = keyring::Entry::new(service, key)?;
        entry.delete_credential()
    }
}

struct OsKeychainState {
    status: KeychainStatus,
    fallback: HashMap<String, Zeroizing<String>>,
}

impl OsKeychainState {
    fn mark_unavailable(&mut self, reason: String) {
        if self.status.is_available() {
            warn!(
                service = KEYCHAIN_SERVICE,
                error = %reason,
                "OS keychain became unavailable; falling back to in-memory token storage"
            );
            self.status = KeychainStatus::Unavailable(reason);
        }
    }
}

/// Cross-platform OS keychain store backed by `keyring`.
///
/// [`OsKeychainStore::new`] defers platform access until the first credential operation so
/// local-only sessions never trigger an OS keychain unlock prompt at startup. When the OS keychain
/// is unavailable or becomes inaccessible at runtime, tokens fall back transparently to zeroized
/// in-memory storage and are never written to disk.
pub struct OsKeychainStore {
    service: &'static str,
    backend: Box<dyn KeychainBackend>,
    state: Mutex<OsKeychainState>,
}

impl OsKeychainStore {
    /// Creates a new [`OsKeychainStore`] without probing the platform OS keychain at startup.
    ///
    /// Starts optimistically as [`KeychainStatus::Available`] and transitions to
    /// [`KeychainStatus::Unavailable`] with zeroized in-memory fallback on the first operation
    /// that encounters storage-access or platform failure.
    pub fn new() -> Self {
        Self::with_backend(KEYCHAIN_SERVICE, Box::new(SystemKeyringBackend))
    }

    /// Probes the platform OS keychain eagerly and returns a store ready for use.
    ///
    /// Performs a read-only lookup on a sentinel key to determine whether the platform keychain is
    /// reachable without creating an entry.
    pub fn probe() -> Self {
        Self::probe_with_backend(KEYCHAIN_SERVICE, Box::new(SystemKeyringBackend))
    }

    fn with_backend(service: &'static str, backend: Box<dyn KeychainBackend>) -> Self {
        Self {
            service,
            backend,
            state: Mutex::new(OsKeychainState {
                status: KeychainStatus::Available,
                fallback: HashMap::new(),
            }),
        }
    }

    fn probe_with_backend(service: &'static str, backend: Box<dyn KeychainBackend>) -> Self {
        let status = match backend.get(service, PROBE_KEY) {
            Ok(_) | Err(keyring::Error::NoEntry) => {
                debug!(service, "OS keychain probe succeeded");
                KeychainStatus::Available
            }
            Err(keyring::Error::NoStorageAccess(err))
            | Err(keyring::Error::PlatformFailure(err)) => {
                let reason = err.to_string();
                warn!(
                    service,
                    error = %reason,
                    "OS keychain unavailable during probe; using in-memory token storage"
                );
                KeychainStatus::Unavailable(reason)
            }
            Err(err) => {
                let reason = err.to_string();
                warn!(
                    service,
                    error = %reason,
                    "OS keychain probe returned unexpected error; using in-memory token storage"
                );
                KeychainStatus::Unavailable(reason)
            }
        };

        Self {
            service,
            backend,
            state: Mutex::new(OsKeychainState {
                status,
                fallback: HashMap::new(),
            }),
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, OsKeychainState> {
        lock_unpoisoned(&self.state)
    }
}

impl Default for OsKeychainStore {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for OsKeychainStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = self.lock_state();
        f.debug_struct("OsKeychainStore")
            .field("service", &self.service)
            .field("status", &state.status)
            .field("fallback_entries", &state.fallback.len())
            .finish()
    }
}

impl SecretStore for OsKeychainStore {
    fn status(&self) -> KeychainStatus {
        self.lock_state().status.clone()
    }

    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        {
            let state = self.lock_state();
            if !state.status.is_available() {
                return Ok(state.fallback.get(key).map(|v| v.as_str().to_owned()));
            }
        }

        match self.backend.get(self.service, key) {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(keyring::Error::NoStorageAccess(err))
            | Err(keyring::Error::PlatformFailure(err)) => {
                let mut state = self.lock_state();
                state.mark_unavailable(err.to_string());
                Ok(state.fallback.get(key).map(|v| v.as_str().to_owned()))
            }
            Err(err) => Err(SecretStoreError::Backend(err.to_string())),
        }
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError> {
        {
            let mut state = self.lock_state();
            if !state.status.is_available() {
                state
                    .fallback
                    .insert(key.to_owned(), Zeroizing::new(secret.to_owned()));
                return Ok(());
            }
        }

        match self.backend.set(self.service, key, secret) {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoStorageAccess(err))
            | Err(keyring::Error::PlatformFailure(err)) => {
                let mut state = self.lock_state();
                state.mark_unavailable(err.to_string());
                state
                    .fallback
                    .insert(key.to_owned(), Zeroizing::new(secret.to_owned()));
                Ok(())
            }
            Err(err) => Err(SecretStoreError::Backend(err.to_string())),
        }
    }

    fn delete(&self, key: &str) -> Result<(), SecretStoreError> {
        {
            let mut state = self.lock_state();
            if !state.status.is_available() {
                state.fallback.remove(key);
                return Ok(());
            }
        }

        match self.backend.delete(self.service, key) {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                self.lock_state().fallback.remove(key);
                Ok(())
            }
            Err(keyring::Error::NoStorageAccess(err))
            | Err(keyring::Error::PlatformFailure(err)) => {
                let mut state = self.lock_state();
                state.mark_unavailable(err.to_string());
                state.fallback.remove(key);
                Ok(())
            }
            Err(err) => Err(SecretStoreError::Backend(err.to_string())),
        }
    }
}

/// In-memory [`SecretStore`] for tests and non-persistent fallback simulation.
///
/// Stored secrets are wrapped in [`Zeroizing`] so memory is cleared when removed or dropped.
pub struct MemorySecretStore {
    status: KeychainStatus,
    entries: Mutex<HashMap<String, Zeroizing<String>>>,
}

impl MemorySecretStore {
    /// Creates an in-memory store reporting [`KeychainStatus::Available`].
    ///
    /// Share an `Arc<MemorySecretStore>` across restarts in tests to simulate a persistent OS
    /// keychain without invoking platform dialogs.
    pub fn persistent() -> Self {
        Self {
            status: KeychainStatus::Available,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Creates an in-memory store reporting [`KeychainStatus::Unavailable`] with `reason`.
    ///
    /// Secrets remain accessible for the lifetime of this instance and start empty on any fresh
    /// instance.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            status: KeychainStatus::Unavailable(reason.into()),
            entries: Mutex::new(HashMap::new()),
        }
    }

    fn lock_entries(&self) -> MutexGuard<'_, HashMap<String, Zeroizing<String>>> {
        lock_unpoisoned(&self.entries)
    }
}

impl Default for MemorySecretStore {
    fn default() -> Self {
        Self::persistent()
    }
}

impl fmt::Debug for MemorySecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let entries = self.lock_entries();
        f.debug_struct("MemorySecretStore")
            .field("status", &self.status)
            .field("entries", &entries.len())
            .finish()
    }
}

impl SecretStore for MemorySecretStore {
    fn status(&self) -> KeychainStatus {
        self.status.clone()
    }

    fn get(&self, key: &str) -> Result<Option<String>, SecretStoreError> {
        let entries = self.lock_entries();
        Ok(entries.get(key).map(|v| v.as_str().to_owned()))
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretStoreError> {
        let mut entries = self.lock_entries();
        entries.insert(key.to_owned(), Zeroizing::new(secret.to_owned()));
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), SecretStoreError> {
        let mut entries = self.lock_entries();
        entries.remove(key);
        Ok(())
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::io;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[derive(Clone, Copy)]
    enum FailureMode {
        None,
        NoStorageAccess,
        PlatformFailure,
        TooLong,
    }

    struct StubBackend {
        entries: Mutex<HashMap<(String, String), String>>,
        failure: Mutex<FailureMode>,
        calls: AtomicUsize,
    }

    impl StubBackend {
        fn new(mode: FailureMode) -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
                failure: Mutex::new(mode),
                calls: AtomicUsize::new(0),
            }
        }

        fn set_failure(&self, mode: FailureMode) {
            *lock_unpoisoned(&self.failure) = mode;
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn check_failure(&self) -> Result<(), keyring::Error> {
            match *lock_unpoisoned(&self.failure) {
                FailureMode::None => Ok(()),
                FailureMode::NoStorageAccess => Err(keyring::Error::NoStorageAccess(Box::new(
                    io::Error::new(io::ErrorKind::PermissionDenied, "keychain locked"),
                ))),
                FailureMode::PlatformFailure => Err(keyring::Error::PlatformFailure(Box::new(
                    io::Error::other("secret service daemon unreachable"),
                ))),
                FailureMode::TooLong => Err(keyring::Error::TooLong("secret".to_owned(), 256)),
            }
        }
    }

    impl KeychainBackend for StubBackend {
        fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.check_failure()?;
            let entries = lock_unpoisoned(&self.entries);
            entries
                .get(&(service.to_owned(), key.to_owned()))
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }

        fn set(&self, service: &str, key: &str, secret: &str) -> Result<(), keyring::Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.check_failure()?;
            let mut entries = lock_unpoisoned(&self.entries);
            entries.insert((service.to_owned(), key.to_owned()), secret.to_owned());
            Ok(())
        }

        fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.check_failure()?;
            let mut entries = lock_unpoisoned(&self.entries);
            entries
                .remove(&(service.to_owned(), key.to_owned()))
                .map(|_| ())
                .ok_or(keyring::Error::NoEntry)
        }
    }

    struct SharedStubBackend(Arc<StubBackend>);

    impl KeychainBackend for SharedStubBackend {
        fn get(&self, service: &str, key: &str) -> Result<String, keyring::Error> {
            self.0.get(service, key)
        }

        fn set(&self, service: &str, key: &str, secret: &str) -> Result<(), keyring::Error> {
            self.0.set(service, key, secret)
        }

        fn delete(&self, service: &str, key: &str) -> Result<(), keyring::Error> {
            self.0.delete(service, key)
        }
    }

    #[test]
    fn memory_secret_store_persistent_round_trips_and_deletes() {
        let store = Arc::new(MemorySecretStore::persistent());
        assert_eq!(store.status(), KeychainStatus::Available);
        assert!(store.status().is_available());
        assert_eq!(store.status().notice(), None);
        assert_eq!(store.status().reason(), None);

        assert_eq!(store.get("connection:abc").expect("get missing"), None);

        store
            .set("connection:abc", "usine_tok_first")
            .expect("set secret");
        assert_eq!(
            store.get("connection:abc").expect("get secret").as_deref(),
            Some("usine_tok_first")
        );

        // Sharing the Arc simulates persistence across restarts in tests.
        let restarted_store = Arc::clone(&store);
        let restarted: Arc<dyn SecretStore> = restarted_store;
        assert_eq!(
            restarted
                .get("connection:abc")
                .expect("get after restart")
                .as_deref(),
            Some("usine_tok_first")
        );

        restarted
            .set("connection:abc", "usine_tok_rotated")
            .expect("overwrite secret");
        assert_eq!(
            store.get("connection:abc").expect("get rotated").as_deref(),
            Some("usine_tok_rotated")
        );

        restarted.delete("connection:abc").expect("delete secret");
        assert_eq!(store.get("connection:abc").expect("get after delete"), None);
        // Deleting an absent key is idempotent.
        restarted
            .delete("connection:abc")
            .expect("delete missing secret");
    }

    #[test]
    fn memory_secret_store_unavailable_keeps_secret_in_memory_only() {
        let store = MemorySecretStore::unavailable("dbus secret service not running");
        let status = store.status();
        assert_eq!(
            status,
            KeychainStatus::Unavailable("dbus secret service not running".to_owned())
        );
        assert!(!status.is_available());
        let notice = status.notice().expect("unavailable notice");
        assert!(notice.contains("keychain"));
        assert!(notice.contains("each launch"));
        assert_eq!(status.reason(), Some("dbus secret service not running"));

        store
            .set("connection:remote-1", "ephemeral_token_xyz")
            .expect("set in-memory secret");
        assert_eq!(
            store
                .get("connection:remote-1")
                .expect("get in-memory secret")
                .as_deref(),
            Some("ephemeral_token_xyz")
        );

        // Debug output must never leak secrets.
        let debug_repr = format!("{store:?}");
        assert!(!debug_repr.contains("ephemeral_token_xyz"));

        // A fresh instance after restart does not retain previous tokens.
        let next_launch = MemorySecretStore::unavailable("dbus secret service not running");
        assert_eq!(
            next_launch
                .get("connection:remote-1")
                .expect("get on fresh instance"),
            None
        );
    }

    #[test]
    fn os_keychain_store_new_is_lazy_and_transitions_on_first_storage_failure() {
        // Constructing the default store never probes the platform keychain.
        assert_eq!(OsKeychainStore::new().status(), KeychainStatus::Available);
        assert_eq!(
            OsKeychainStore::default().status(),
            KeychainStatus::Available
        );

        // Construction with a failing backend performs zero backend calls and reports Available.
        let get_backend = Arc::new(StubBackend::new(FailureMode::NoStorageAccess));
        let get_store = OsKeychainStore::with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&get_backend))),
        );
        assert_eq!(get_backend.call_count(), 0);
        assert_eq!(get_store.status(), KeychainStatus::Available);

        // First get transitions to Unavailable and keeps subsequent calls in memory.
        assert_eq!(get_store.get("connection:lazy-1").expect("lazy get"), None);
        assert_eq!(get_backend.call_count(), 1);
        assert!(!get_store.status().is_available());
        assert!(get_store.status().notice().is_some());
        assert!(get_store.status().reason().is_some());

        get_store
            .set("connection:lazy-1", "mem_token")
            .expect("fallback set after lazy get");
        assert_eq!(
            get_store
                .get("connection:lazy-1")
                .expect("fallback get")
                .as_deref(),
            Some("mem_token")
        );
        assert_eq!(get_backend.call_count(), 1);

        // First set against PlatformFailure transitions cleanly and retains secret in memory.
        let set_backend = Arc::new(StubBackend::new(FailureMode::PlatformFailure));
        let set_store = OsKeychainStore::with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&set_backend))),
        );
        assert_eq!(set_backend.call_count(), 0);
        set_store
            .set("connection:lazy-2", "ephemeral_token")
            .expect("lazy set fallback");
        assert_eq!(set_backend.call_count(), 1);
        assert!(!set_store.status().is_available());
        assert_eq!(
            set_store
                .get("connection:lazy-2")
                .expect("get fallback")
                .as_deref(),
            Some("ephemeral_token")
        );
        assert_eq!(set_backend.call_count(), 1);

        // First delete against NoStorageAccess transitions cleanly without error.
        let del_backend = Arc::new(StubBackend::new(FailureMode::NoStorageAccess));
        let del_store = OsKeychainStore::with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&del_backend))),
        );
        assert_eq!(del_backend.call_count(), 0);
        del_store
            .delete("connection:lazy-3")
            .expect("lazy delete fallback");
        assert_eq!(del_backend.call_count(), 1);
        assert!(!del_store.status().is_available());
    }

    #[test]
    fn os_keychain_store_probe_handles_available_and_unavailable_backends() {
        let healthy = Arc::new(StubBackend::new(FailureMode::None));
        let store = OsKeychainStore::probe_with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&healthy))),
        );
        assert!(store.status().is_available());
        assert_eq!(store.get("connection:1").expect("no entry"), None);
        store.delete("connection:1").expect("delete missing ok");

        store
            .set("connection:1", "persisted_secret")
            .expect("set in backend");
        assert_eq!(
            store
                .get("connection:1")
                .expect("get from backend")
                .as_deref(),
            Some("persisted_secret")
        );
        store.delete("connection:1").expect("delete from backend");
        assert_eq!(store.get("connection:1").expect("deleted"), None);

        // Probe failure via PlatformFailure switches immediately to in-memory fallback.
        let unavailable_backend = Arc::new(StubBackend::new(FailureMode::PlatformFailure));
        let fallback_store = OsKeychainStore::probe_with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&unavailable_backend))),
        );
        assert!(!fallback_store.status().is_available());
        assert!(fallback_store.status().notice().is_some());
        let calls_after_probe = unavailable_backend.call_count();

        fallback_store
            .set("connection:2", "mem_only_token")
            .expect("set fallback");
        assert_eq!(
            fallback_store
                .get("connection:2")
                .expect("get fallback")
                .as_deref(),
            Some("mem_only_token")
        );
        assert!(!format!("{fallback_store:?}").contains("mem_only_token"));
        fallback_store
            .delete("connection:2")
            .expect("delete fallback");
        assert_eq!(
            fallback_store
                .get("connection:2")
                .expect("deleted fallback"),
            None
        );
        // Once unavailable, operations stay in memory without hitting the broken backend again.
        assert_eq!(unavailable_backend.call_count(), calls_after_probe);
    }

    #[test]
    fn os_keychain_store_falls_back_on_runtime_storage_failure_and_surfaces_other_errors() {
        let backend = Arc::new(StubBackend::new(FailureMode::None));
        let store = OsKeychainStore::probe_with_backend(
            KEYCHAIN_SERVICE,
            Box::new(SharedStubBackend(Arc::clone(&backend))),
        );
        assert!(store.status().is_available());

        // Unexpected backend errors propagate without flipping availability.
        backend.set_failure(FailureMode::TooLong);
        let err = store
            .set("connection:3", "oversized")
            .expect_err("too long should fail");
        assert!(matches!(err, SecretStoreError::Backend(_)));
        assert!(store.status().is_available());

        // Runtime NoStorageAccess transitions to Unavailable and keeps token in memory.
        backend.set_failure(FailureMode::NoStorageAccess);
        store
            .set("connection:3", "runtime_fallback_secret")
            .expect("fallback set");
        assert!(!store.status().is_available());
        assert_eq!(
            store.get("connection:3").expect("fallback get").as_deref(),
            Some("runtime_fallback_secret")
        );
    }

    #[test]
    fn keychain_status_round_trips_through_json() {
        for status in [
            KeychainStatus::Available,
            KeychainStatus::Unavailable("locked".to_owned()),
        ] {
            let encoded = serde_json::to_string(&status).expect("serialize");
            let decoded: KeychainStatus = serde_json::from_str(&encoded).expect("deserialize");
            assert_eq!(decoded, status);
        }
    }
}
