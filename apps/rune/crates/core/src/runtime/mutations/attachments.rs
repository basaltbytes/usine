use std::io::Read;
use std::path::PathBuf;

use super::*;
use crate::api::types::{
    ATTACHMENT_LIMIT, Attachment, AttachmentUpload, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS,
    validate_uploads,
};

pub(super) fn read_uploads(paths: Vec<PathBuf>) -> Result<Vec<AttachmentUpload>, String> {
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
        if meta.len() > remaining as u64 {
            return Err(ATTACHMENT_LIMIT.into());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(&path)
            .and_then(|file| file.take(remaining as u64 + 1).read_to_end(&mut bytes))
            .map_err(|e| format!("{name}: {e}"))?;
        remaining = remaining.checked_sub(bytes.len()).ok_or(ATTACHMENT_LIMIT)?;
        files.push(AttachmentUpload {
            name,
            media_type: mime_guess::from_path(&path)
                .first_or_octet_stream()
                .to_string(),
            data: bytes.into(),
        });
    }
    validate_uploads(&files)?;
    Ok(files)
}

impl FetchCtx {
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
            let saved = match result {
                Ok(data) => tokio::fs::write(path, data)
                    .await
                    .map_err(|err| ApiError::Protocol(err.to_string())),
                Err(err) => Err(err),
            };
            self.finish_action("Save attachment", saved);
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
#[allow(clippy::unwrap_used)]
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
            read_uploads(vec![large, log]).unwrap_err(),
            ATTACHMENT_LIMIT
        );
    }
}
