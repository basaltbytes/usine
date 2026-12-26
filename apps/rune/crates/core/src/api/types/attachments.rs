use std::fmt;
use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

pub const MAX_ATTACHMENTS: usize = 8;
pub const MAX_ATTACHMENT_BYTES: usize = 2 * 1024 * 1024;
pub const ATTACHMENT_LIMIT: &str = "Attach up to 8 files totaling 2 MiB or less per message.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub media_type: String,
    pub size: usize,
}

impl Attachment {
    pub fn is_image(&self) -> bool {
        matches!(
            self.media_type.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        )
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum MessageBody {
    Text(String),
    Attached {
        text: String,
        attachments: Vec<Attachment>,
    },
    /// The body of a message that the server has, as it is.
    Stored(Value),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUpload {
    pub name: String,
    pub media_type: String,
    #[serde(serialize_with = "encode_data")]
    pub data: Arc<[u8]>,
}

fn encode_data<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&STANDARD.encode(bytes))
}

impl fmt::Debug for AttachmentUpload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentUpload")
            .field("size", &self.data.len())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(transparent)]
pub struct Uploads(Vec<AttachmentUpload>);

impl Uploads {
    pub fn new(files: Vec<AttachmentUpload>) -> Result<Self, &'static str> {
        Self::check_limits(&[], &files)?;
        if files.iter().any(|file| {
            [&file.name, &file.media_type]
                .iter()
                .any(|s| s.is_empty() || s.encode_utf16().count() > 255)
        }) {
            return Err("File names and media types must contain 1 to 255 characters.");
        }
        Ok(Self(files))
    }

    fn check_limits(
        current: &[AttachmentUpload],
        added: &[AttachmentUpload],
    ) -> Result<(), &'static str> {
        if current.len() + added.len() > MAX_ATTACHMENTS
            || current
                .iter()
                .chain(added)
                .map(|file| file.data.len())
                .sum::<usize>()
                > MAX_ATTACHMENT_BYTES
        {
            return Err(ATTACHMENT_LIMIT);
        }
        Ok(())
    }

    pub fn try_append(&mut self, added: Self) -> Result<(), &'static str> {
        Self::check_limits(self, &added)?;
        self.0.extend(added.0);
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn remove(&mut self, index: usize) {
        self.0.remove(index);
    }
}

impl std::ops::Deref for Uploads {
    type Target = [AttachmentUpload];

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

pub fn draft_text(text: &str, files: &[AttachmentUpload]) -> String {
    if text.trim().is_empty() {
        files
            .iter()
            .map(|f| f.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        text.to_owned()
    }
}
