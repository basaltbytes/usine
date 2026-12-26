use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

use super::*;
use crate::api::types::{
    ATTACHMENT_LIMIT, Attachment, AttachmentUpload, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, Uploads,
};
use crate::runtime::actor::RuntimeActor;

impl RuntimeActor {
    pub(in crate::runtime) fn spawn_attachment_read(&self, request: u64, paths: Vec<PathBuf>) {
        let sink = Arc::clone(&self.sink);
        tokio::spawn(async move {
            let result = tokio::task::spawn_blocking(move || read_uploads(paths))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r);
            sink.emit(BackendEvent::AttachmentsRead { request, result });
        });
    }
}

fn read_uploads(paths: Vec<PathBuf>) -> Result<Uploads, String> {
    if paths.len() > MAX_ATTACHMENTS {
        return Err(ATTACHMENT_LIMIT.into());
    }
    let mut remaining = MAX_ATTACHMENT_BYTES;
    let mut files = Vec::new();
    for path in paths {
        let name = path
            .file_name()
            .ok_or("Missing file name")?
            .to_string_lossy()
            .into_owned();
        let meta = path.metadata().map_err(|e| format!("{name}: {e}"))?;
        if !meta.is_file() {
            return Err(format!("{name} is not a regular file."));
        }
        let bytes = read_bounded(meta.len(), remaining, &name, || std::fs::File::open(&path))?;
        remaining -= bytes.len();
        files.push(AttachmentUpload {
            name,
            media_type: mime_guess::from_path(&path)
                .first_or_octet_stream()
                .to_string(),
            data: bytes.into(),
        });
    }
    Uploads::new(files).map_err(str::to_owned)
}

fn read_bounded<R: Read>(
    size: u64,
    remaining: usize,
    name: &str,
    open: impl FnOnce() -> std::io::Result<R>,
) -> Result<Vec<u8>, String> {
    if size > remaining as u64 {
        return Err(ATTACHMENT_LIMIT.into());
    }
    let mut bytes = Vec::new();
    open()
        .and_then(|file| file.take(remaining as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("{name}: {e}"))?;
    if bytes.len() > remaining {
        return Err(ATTACHMENT_LIMIT.into());
    }
    Ok(bytes)
}

impl FetchCtx {
    pub(super) async fn save_download(
        &self,
        label: &str,
        path: PathBuf,
        result: Result<impl AsRef<[u8]>, ApiError>,
    ) {
        let saved = match result {
            Ok(data) => tokio::fs::write(path, data)
                .await
                .map_err(|err| ApiError::Protocol(err.to_string())),
            Err(err) => Err(err),
        };
        self.finish_action(label, saved);
    }

    pub(super) async fn download_attachment(
        &self,
        conversation_id: String,
        file: Attachment,
        destination: Option<PathBuf>,
    ) {
        let result = self
            .client
            .conversation_attachment(&conversation_id, &file)
            .await;
        if let Some(path) = destination {
            self.save_download("Save attachment", path, result).await;
        } else {
            if let Err(err) = &result {
                self.observe_api_error(err);
                warn!(attachment = %file.id, error = %err, "Could not load preview");
            }
            self.emit(BackendEvent::AttachmentPreview {
                conversation_id,
                id: file.id,
                result: result.map_err(|e| e.to_string()),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_reader_preserves_bytes_and_rejects_oversized_selections() {
        let temp = tempfile::tempdir().unwrap();
        let log = temp.path().join("log.txt");
        std::fs::write(&log, [0, 255]).unwrap();
        let files = read_uploads(vec![log.clone()]).unwrap();
        assert_eq!(files[0].media_type, "text/plain");
        assert_eq!(&*files[0].data, &[0, 255]);
        let large = temp.path().join("large");
        std::fs::File::create(&large)
            .unwrap()
            .set_len(MAX_ATTACHMENT_BYTES as u64)
            .unwrap();
        assert_eq!(
            read_uploads(vec![log, large.clone()]).unwrap_err(),
            ATTACHMENT_LIMIT
        );
        std::fs::File::create(&large)
            .unwrap()
            .set_len(MAX_ATTACHMENT_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(read_uploads(vec![large]).unwrap_err(), ATTACHMENT_LIMIT);
    }

    #[test]
    fn oversized_files_are_skipped_and_growing_files_stop_at_the_first_excess_byte() {
        let mut source = std::io::Cursor::new(b"large");
        assert_eq!(
            read_bounded(5, 2, "large", || Ok(&mut source)).unwrap_err(),
            ATTACHMENT_LIMIT
        );
        assert_eq!(source.position(), 0);
        assert_eq!(
            read_bounded(2, 2, "large", || Ok(&mut source)).unwrap_err(),
            ATTACHMENT_LIMIT
        );
        assert_eq!(source.position(), 3);
    }
}
