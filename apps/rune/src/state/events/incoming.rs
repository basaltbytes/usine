use rune::Tx;
use tokio::sync::mpsc::UnboundedSender;
use usine_rune_core::commands::AppCommand;

use crate::state::AppState;

const MAX_PENDING_INCOMING_URLS: usize = 16;

impl AppState {
    /// Attaches the background command channel and flushes any launch-time incoming URLs.
    pub fn set_cmd_tx(&mut self, cmd_tx: UnboundedSender<AppCommand>) {
        self.cmd_tx = Some(cmd_tx);
        for url in std::mem::take(&mut self.pending_incoming_urls) {
            self.send(AppCommand::HandleIncomingUrl(url));
        }
    }

    /// Forwards an incoming `usine-desktop://` callback URL to the background runtime actor,
    /// buffering it if the actor channel has not attached yet.
    pub fn handle_incoming_url(&mut self, url: &str, _tx: &mut Tx) {
        if url.trim().is_empty() {
            return;
        }
        if self.cmd_tx.is_some() {
            self.send(AppCommand::HandleIncomingUrl(url.to_owned()));
        } else if self.pending_incoming_urls.len() < MAX_PENDING_INCOMING_URLS {
            self.pending_incoming_urls.push(url.to_owned());
        }
    }
}
