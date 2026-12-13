//! Cryptographic and OS-native verification for downloaded desktop update artifacts.

use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::{Command, Stdio};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use ring::digest::{Context, SHA256, digest};
use ring::signature::{ED25519, UnparsedPublicKey};
use thiserror::Error;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tracing::debug;

use crate::updater::protocol::is_sha256_hex;

/// Domain separation prefix signed by the Linux Ed25519 release signing key.
pub const LINUX_SIGNATURE_DOMAIN: &str = "dev.usine.desktop.linux-artifact.v1";

/// Expected macOS `CFBundleIdentifier` for signed desktop releases.
pub const MACOS_BUNDLE_ID: &str = "dev.usine.desktop";

const FILE_HASH_BUFFER_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum VerifyError {
    #[error("I/O error verifying {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("artifact exceeded expected size of {expected} bytes (received {actual} bytes)")]
    SizeExceeded { expected: u64, actual: u64 },
    #[error("artifact size mismatch: expected {expected} bytes, got {actual} bytes")]
    SizeMismatch { expected: u64, actual: u64 },
    #[error("artifact SHA-256 mismatch: expected {expected}, got {actual}")]
    Sha256Mismatch { expected: String, actual: String },
    #[error("invalid SHA-256 digest format `{0}`")]
    InvalidSha256Format(String),
    #[error("invalid Ed25519 public key: {0}")]
    InvalidPublicKey(String),
    #[error("invalid Ed25519 signature format: {0}")]
    InvalidSignatureFormat(String),
    #[error("Ed25519 signature verification failed")]
    SignatureInvalid,
    #[error("invalid bundle Info.plist at {}: {detail}", path.display())]
    InvalidPlist { path: PathBuf, detail: String },
    #[error("bundle identifier mismatch: expected `{expected}`, got `{actual}`")]
    BundleIdMismatch { expected: String, actual: String },
    #[error("bundle version mismatch: expected `{expected}`, got `{actual}`")]
    BundleVersionMismatch { expected: String, actual: String },
    #[error("invalid macOS codesign requirement parameter: {0}")]
    InvalidCodesignParameter(String),
    #[error("macOS code signature verification failed: {detail}")]
    CodesignFailed { detail: String },
    #[error("macOS Gatekeeper assessment failed: {detail}")]
    GatekeeperFailed { detail: String },
    #[error("Windows Authenticode verification failed: {detail}")]
    AuthenticodeFailed { detail: String },
    #[error("verification unsupported on this platform: {0}")]
    UnsupportedPlatform(&'static str),
}

/// Incremental SHA-256 hasher enforcing an exact expected byte length and failing closed on overflow.
pub struct StreamingHasher {
    context: Context,
    expected_size: u64,
    bytes_hashed: u64,
}

impl StreamingHasher {
    /// Creates a new streaming hasher bounded strictly to `expected_size` bytes.
    pub fn new(expected_size: u64) -> Self {
        Self {
            context: Context::new(&SHA256),
            expected_size,
            bytes_hashed: 0,
        }
    }

    /// Feeds `chunk` into the hasher, failing closed immediately if total bytes exceed `expected_size`.
    pub fn update(&mut self, chunk: &[u8]) -> Result<u64, VerifyError> {
        let next_total =
            self.bytes_hashed
                .checked_add(chunk.len() as u64)
                .ok_or(VerifyError::SizeExceeded {
                    expected: self.expected_size,
                    actual: u64::MAX,
                })?;
        if next_total > self.expected_size {
            return Err(VerifyError::SizeExceeded {
                expected: self.expected_size,
                actual: next_total,
            });
        }
        self.context.update(chunk);
        self.bytes_hashed = next_total;
        Ok(self.bytes_hashed)
    }

    /// Returns total bytes accepted so far.
    pub fn bytes_hashed(&self) -> u64 {
        self.bytes_hashed
    }

    /// Finishes hashing, verifying exact byte length and lowercase SHA-256 match.
    pub fn finalize(self, expected_sha256: &str) -> Result<String, VerifyError> {
        if !is_sha256_hex(expected_sha256) {
            return Err(VerifyError::InvalidSha256Format(expected_sha256.to_owned()));
        }
        if self.bytes_hashed != self.expected_size {
            return Err(VerifyError::SizeMismatch {
                expected: self.expected_size,
                actual: self.bytes_hashed,
            });
        }
        let actual = encode_hex_lower(self.context.finish().as_ref());
        if actual != expected_sha256 {
            return Err(VerifyError::Sha256Mismatch {
                expected: expected_sha256.to_owned(),
                actual,
            });
        }
        Ok(actual)
    }
}

/// Streams a file on disk through [`StreamingHasher`] to verify exact size and SHA-256.
pub fn verify_file_sha256(
    path: &Path,
    expected_size: u64,
    expected_sha256: &str,
) -> Result<String, VerifyError> {
    let mut file = File::open(path).map_err(|source| VerifyError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut hasher = StreamingHasher::new(expected_size);
    let mut buf = [0u8; FILE_HASH_BUFFER_BYTES];
    loop {
        let read = file.read(&mut buf).map_err(|source| VerifyError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read])?;
    }
    hasher.finalize(expected_sha256)
}

/// Computes the lowercase hexadecimal SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let hash = digest(&SHA256, bytes);
    encode_hex_lower(hash.as_ref())
}

/// Encodes `bytes` as lowercase hexadecimal.
pub fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Decodes a hexadecimal string into raw bytes, returning `None` on odd length or non-hex input.
pub fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut idx = 0;
    while idx < bytes.len() {
        let hi = decode_nibble(bytes[idx])?;
        let lo = decode_nibble(bytes[idx + 1])?;
        out.push((hi << 4) | lo);
        idx += 2;
    }
    Some(out)
}

fn decode_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Parses a 64-character hexadecimal Ed25519 public key into its 32-byte representation.
pub fn parse_ed25519_public_key_hex(hex: &str) -> Result<[u8; 32], VerifyError> {
    let trimmed = hex.trim();
    if trimmed.len() != 64 {
        return Err(VerifyError::InvalidPublicKey(format!(
            "expected 64 hex characters, got {}",
            trimmed.len()
        )));
    }
    let decoded = decode_hex(trimmed)
        .ok_or_else(|| VerifyError::InvalidPublicKey("contains non-hex characters".to_owned()))?;
    decoded
        .try_into()
        .map_err(|_| VerifyError::InvalidPublicKey("expected 32 key bytes".to_owned()))
}

/// Parses a 64-byte Ed25519 signature encoded as raw 64 bytes, 128-char hex, or standard base64.
pub fn parse_ed25519_signature(raw: &[u8]) -> Result<[u8; 64], VerifyError> {
    if raw.len() == 64 {
        let mut sig = [0u8; 64];
        sig.copy_from_slice(raw);
        return Ok(sig);
    }
    let text = std::str::from_utf8(raw).map_err(|_| {
        VerifyError::InvalidSignatureFormat(format!(
            "expected 64 raw bytes or UTF-8 hex/base64, got {} bytes",
            raw.len()
        ))
    })?;
    let trimmed = text.trim();
    if trimmed.len() == 128
        && let Some(decoded) = decode_hex(trimmed)
        && let Ok(sig) = <[u8; 64]>::try_from(decoded)
    {
        return Ok(sig);
    }
    if let Ok(decoded) = BASE64_STANDARD.decode(trimmed)
        && let Ok(sig) = <[u8; 64]>::try_from(decoded)
    {
        return Ok(sig);
    }
    Err(VerifyError::InvalidSignatureFormat(format!(
        "signature payload ({} bytes) is neither 64 raw bytes, 128 hex chars, nor base64",
        raw.len()
    )))
}

/// Verifies a Linux artifact Ed25519 signature over `dev.usine.desktop.linux-artifact.v1\n{sha256}\n`.
pub fn verify_linux_ed25519(
    sha256: &str,
    signature_raw: &[u8],
    public_key_hex: &str,
) -> Result<(), VerifyError> {
    if !is_sha256_hex(sha256) {
        return Err(VerifyError::InvalidSha256Format(sha256.to_owned()));
    }
    let public_key = parse_ed25519_public_key_hex(public_key_hex)?;
    let signature = parse_ed25519_signature(signature_raw)?;
    let payload = linux_signature_payload(sha256);
    UnparsedPublicKey::new(&ED25519, &public_key)
        .verify(payload.as_bytes(), &signature)
        .map_err(|_| VerifyError::SignatureInvalid)
}

/// Builds the exact domain-separated message signed for Linux update artifacts.
pub fn linux_signature_payload(sha256: &str) -> String {
    format!("{LINUX_SIGNATURE_DOMAIN}\n{sha256}\n")
}

/// Builds the Apple `codesign -R=...` designated requirement string for signed macOS releases.
pub fn build_macos_designated_requirement(
    bundle_id: &str,
    team_id: &str,
    require_notarized: bool,
) -> Result<String, VerifyError> {
    if bundle_id.is_empty()
        || !bundle_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Err(VerifyError::InvalidCodesignParameter(format!(
            "invalid bundle identifier `{bundle_id}`"
        )));
    }
    let trimmed_team = team_id.trim();
    if trimmed_team.is_empty()
        || trimmed_team.len() > 32
        || !trimmed_team.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err(VerifyError::InvalidCodesignParameter(format!(
            "invalid Apple Team ID `{team_id}`"
        )));
    }
    let mut req = format!(
        "anchor apple generic and identifier \"{bundle_id}\" \
         and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
         and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
         and certificate leaf[subject.OU] = \"{trimmed_team}\""
    );
    if require_notarized {
        req.push_str(" and notarized");
    }
    Ok(req)
}

/// Reads a top-level string value from a macOS `Info.plist`.
///
/// Uses `/usr/libexec/PlistBuddy` on macOS (supporting both XML and binary plists) and falls back
/// to parsing XML `<key>...</key><string>...</string>` pairs.
pub fn read_macos_plist_string(plist_path: &Path, key: &str) -> Result<String, VerifyError> {
    if !plist_path.is_file() {
        return Err(VerifyError::InvalidPlist {
            path: plist_path.to_path_buf(),
            detail: "Info.plist does not exist".to_owned(),
        });
    }

    #[cfg(target_os = "macos")]
    {
        let print_cmd = format!("Print :{key}");
        match Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", &print_cmd])
            .arg(plist_path)
            .stdin(Stdio::null())
            .output()
        {
            Ok(output) if output.status.success() => {
                let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                if !value.is_empty() {
                    return Ok(value);
                }
            }
            Ok(output) => {
                debug!(
                    path = %plist_path.display(),
                    key,
                    stderr = %String::from_utf8_lossy(&output.stderr).trim(),
                    "PlistBuddy key lookup failed; trying XML fallback"
                );
            }
            Err(err) => {
                debug!(
                    path = %plist_path.display(),
                    key,
                    error = %err,
                    "Failed to spawn PlistBuddy; trying XML fallback"
                );
            }
        }
    }

    let raw = std::fs::read_to_string(plist_path).map_err(|source| VerifyError::Io {
        path: plist_path.to_path_buf(),
        source,
    })?;
    parse_xml_plist_string(&raw, key).ok_or_else(|| VerifyError::InvalidPlist {
        path: plist_path.to_path_buf(),
        detail: format!("missing or non-string key `{key}`"),
    })
}

/// Extracts a `<string>` value following `<key>{key}</key>` in an XML property list.
pub fn parse_xml_plist_string(xml: &str, key: &str) -> Option<String> {
    let key_tag = format!("<key>{key}</key>");
    let start = xml.find(&key_tag)? + key_tag.len();
    let rest = xml[start..].trim_start();
    let after_open = rest.strip_prefix("<string>")?;
    let end = after_open.find("</string>")?;
    let raw_value = after_open[..end].trim();
    if raw_value.is_empty() {
        return None;
    }
    Some(unescape_xml_entities(raw_value))
}

fn unescape_xml_entities(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

/// Verifies a staged macOS `.app` bundle's `Info.plist` metadata, code signature, designated
/// requirement (when `team_id` is set), and optional Gatekeeper notarization assessment.
pub fn verify_macos_bundle(
    bundle: &Path,
    expected_version: &str,
    expected_bundle_id: &str,
    team_id: Option<&str>,
    check_notarized: bool,
) -> Result<(), VerifyError> {
    let plist_path = bundle.join("Contents").join("Info.plist");
    let actual_bundle_id = read_macos_plist_string(&plist_path, "CFBundleIdentifier")?;
    if actual_bundle_id != expected_bundle_id {
        return Err(VerifyError::BundleIdMismatch {
            expected: expected_bundle_id.to_owned(),
            actual: actual_bundle_id,
        });
    }

    let actual_version = read_macos_plist_string(&plist_path, "CFBundleShortVersionString")?;
    if actual_version != expected_version {
        return Err(VerifyError::BundleVersionMismatch {
            expected: expected_version.to_owned(),
            actual: actual_version,
        });
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/codesign");
        cmd.args(["--verify", "--deep", "--strict"]);
        if let Some(team) = team_id.map(str::trim).filter(|t| !t.is_empty()) {
            let req =
                build_macos_designated_requirement(expected_bundle_id, team, check_notarized)?;
            cmd.arg(format!("-R={req}"));
        }
        cmd.arg(bundle).stdin(Stdio::null());

        let output = cmd.output().map_err(|err| VerifyError::CodesignFailed {
            detail: format!("failed to run /usr/bin/codesign: {err}"),
        })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(VerifyError::CodesignFailed {
                detail: if stderr.is_empty() {
                    format!("codesign exited with {}", output.status)
                } else {
                    stderr
                },
            });
        }

        if check_notarized {
            let spctl = Command::new("/usr/sbin/spctl")
                .args(["--assess", "--type", "execute"])
                .arg(bundle)
                .stdin(Stdio::null())
                .output()
                .map_err(|err| VerifyError::GatekeeperFailed {
                    detail: format!("failed to run /usr/sbin/spctl: {err}"),
                })?;
            if !spctl.status.success() {
                let stderr = String::from_utf8_lossy(&spctl.stderr).trim().to_owned();
                return Err(VerifyError::GatekeeperFailed {
                    detail: if stderr.is_empty() {
                        format!("spctl exited with {}", spctl.status)
                    } else {
                        stderr
                    },
                });
            }
        }

        debug!(
            bundle = %bundle.display(),
            version = expected_version,
            bundle_id = expected_bundle_id,
            check_notarized,
            "Verified macOS update bundle signature"
        );
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (team_id, check_notarized);
        Err(VerifyError::UnsupportedPlatform(
            "macOS bundle verification requires macOS",
        ))
    }
}

/// Verifies a Windows binary or installer Authenticode signature via PowerShell
/// `Get-AuthenticodeSignature`.
pub fn verify_windows_authenticode(
    path: &Path,
    expected_publisher: &str,
) -> Result<(), VerifyError> {
    #[cfg(target_os = "windows")]
    {
        let script = "$sig = Get-AuthenticodeSignature -LiteralPath $env:USINE_VERIFY_PATH; \
                      Write-Output $sig.Status; \
                      if ($sig.SignerCertificate) { Write-Output $sig.SignerCertificate.Subject }";
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("USINE_VERIFY_PATH", path)
            .stdin(Stdio::null())
            .output()
            .map_err(|err| VerifyError::AuthenticodeFailed {
                detail: format!("failed to run powershell.exe: {err}"),
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(VerifyError::AuthenticodeFailed {
                detail: if stderr.is_empty() {
                    format!("powershell exited with {}", output.status)
                } else {
                    stderr
                },
            });
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_authenticode_output(&stdout, expected_publisher)?;
        debug!(
            path = %path.display(),
            publisher = expected_publisher,
            "Verified Windows Authenticode signature"
        );
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (path, expected_publisher);
        Err(VerifyError::UnsupportedPlatform(
            "Windows Authenticode verification requires Windows",
        ))
    }
}

/// Parses PowerShell `Get-AuthenticodeSignature` status and certificate subject lines.
pub fn parse_authenticode_output(
    stdout: &str,
    expected_publisher: &str,
) -> Result<(), VerifyError> {
    let mut lines = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(status) = lines.next() else {
        return Err(VerifyError::AuthenticodeFailed {
            detail: "empty output from Get-AuthenticodeSignature".to_owned(),
        });
    };
    if !status.eq_ignore_ascii_case("Valid") {
        return Err(VerifyError::AuthenticodeFailed {
            detail: format!("signature status is `{status}` (expected `Valid`)"),
        });
    }
    let publisher = expected_publisher.trim();
    if !publisher.is_empty() {
        let subject = lines.next().unwrap_or("");
        if !subject.contains(publisher) {
            return Err(VerifyError::AuthenticodeFailed {
                detail: format!(
                    "signer subject `{subject}` does not match expected publisher `{publisher}`"
                ),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use tempfile::TempDir;

    use super::*;

    #[test]
    fn streaming_sha256_accepts_exact_match_and_rejects_tamper_or_wrong_size() {
        let payload = b"usine desktop release artifact payload";
        let expected_hash = sha256_hex(payload);

        let mut hasher = StreamingHasher::new(payload.len() as u64);
        hasher.update(&payload[..10]).expect("chunk 1");
        hasher.update(&payload[10..]).expect("chunk 2");
        let verified = hasher.finalize(&expected_hash).expect("exact match");
        assert_eq!(verified, expected_hash);

        // Oversize fails closed immediately on update.
        let mut oversized = StreamingHasher::new(10);
        oversized.update(&payload[..6]).expect("within bound");
        assert!(matches!(
            oversized.update(&payload[6..12]),
            Err(VerifyError::SizeExceeded {
                expected: 10,
                actual: 12
            })
        ));

        // Undersize fails on finalize.
        let mut undersized = StreamingHasher::new(payload.len() as u64 + 1);
        undersized.update(payload).expect("under bound");
        assert!(matches!(
            undersized.finalize(&expected_hash),
            Err(VerifyError::SizeMismatch { .. })
        ));

        // Tampered payload fails with Sha256Mismatch.
        let mut tampered = payload.to_vec();
        tampered[0] ^= 0xff;
        let mut hasher = StreamingHasher::new(tampered.len() as u64);
        hasher.update(&tampered).expect("size ok");
        assert!(matches!(
            hasher.finalize(&expected_hash),
            Err(VerifyError::Sha256Mismatch { .. })
        ));

        // File-level verification.
        let tmp = TempDir::new().expect("temp dir");
        let file_path = tmp.path().join("artifact.bin");
        std::fs::write(&file_path, payload).expect("write artifact");
        verify_file_sha256(&file_path, payload.len() as u64, &expected_hash).expect("verify file");
    }

    #[test]
    fn verifies_and_rejects_linux_ed25519_signatures() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("generate keypair");
        let keypair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("load keypair");
        let pub_hex = encode_hex_lower(keypair.public_key().as_ref());

        let artifact_sha = sha256_hex(b"linux-binary-bytes");
        let message = linux_signature_payload(&artifact_sha);
        let sig = keypair.sign(message.as_bytes());
        let sig_bytes = sig.as_ref();

        // Raw 64-byte signature
        verify_linux_ed25519(&artifact_sha, sig_bytes, &pub_hex).expect("raw sig valid");

        // Hex-encoded signature
        let sig_hex = encode_hex_lower(sig_bytes);
        verify_linux_ed25519(&artifact_sha, sig_hex.as_bytes(), &pub_hex).expect("hex sig valid");

        // Base64-encoded signature with trailing newline
        let sig_b64 = format!("{}\n", BASE64_STANDARD.encode(sig_bytes));
        verify_linux_ed25519(&artifact_sha, sig_b64.as_bytes(), &pub_hex)
            .expect("base64 sig valid");

        // Tampered signature byte -> SignatureInvalid
        let mut bad_sig = sig_bytes.to_vec();
        bad_sig[0] ^= 0x01;
        assert!(matches!(
            verify_linux_ed25519(&artifact_sha, &bad_sig, &pub_hex),
            Err(VerifyError::SignatureInvalid)
        ));

        // Tampered artifact SHA -> SignatureInvalid
        let other_sha = sha256_hex(b"tampered-linux-binary");
        assert!(matches!(
            verify_linux_ed25519(&other_sha, sig_bytes, &pub_hex),
            Err(VerifyError::SignatureInvalid)
        ));

        // Wrong public key -> SignatureInvalid
        let other_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("other keypair");
        let other_kp = Ed25519KeyPair::from_pkcs8(other_pkcs8.as_ref()).expect("load other");
        let other_pub_hex = encode_hex_lower(other_kp.public_key().as_ref());
        assert!(matches!(
            verify_linux_ed25519(&artifact_sha, sig_bytes, &other_pub_hex),
            Err(VerifyError::SignatureInvalid)
        ));

        // Short / malformed signature -> InvalidSignatureFormat
        assert!(matches!(
            verify_linux_ed25519(&artifact_sha, b"too-short", &pub_hex),
            Err(VerifyError::InvalidSignatureFormat(_))
        ));

        // Malformed public key -> InvalidPublicKey
        assert!(matches!(
            verify_linux_ed25519(&artifact_sha, sig_bytes, "abcd"),
            Err(VerifyError::InvalidPublicKey(_))
        ));
    }

    #[test]
    fn builds_macos_designated_requirement_and_parses_plist_and_authenticode() {
        let req = build_macos_designated_requirement(MACOS_BUNDLE_ID, "TEAM123456", false)
            .expect("requirement");
        assert!(req.contains("identifier \"dev.usine.desktop\""));
        assert!(req.contains("certificate leaf[subject.OU] = \"TEAM123456\""));
        assert!(!req.contains("notarized"));

        let req_notarized = build_macos_designated_requirement(MACOS_BUNDLE_ID, "TEAM123456", true)
            .expect("notarized requirement");
        assert!(req_notarized.ends_with(" and notarized"));

        assert!(matches!(
            build_macos_designated_requirement(MACOS_BUNDLE_ID, "BAD\"TEAM", false),
            Err(VerifyError::InvalidCodesignParameter(_))
        ));

        let plist_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>dev.usine.desktop</string>
  <key>CFBundleShortVersionString</key>
  <string>0.10.0</string>
</dict>
</plist>"#;
        assert_eq!(
            parse_xml_plist_string(plist_xml, "CFBundleIdentifier").as_deref(),
            Some("dev.usine.desktop")
        );
        assert_eq!(
            parse_xml_plist_string(plist_xml, "CFBundleShortVersionString").as_deref(),
            Some("0.10.0")
        );
        assert_eq!(parse_xml_plist_string(plist_xml, "MissingKey"), None);

        parse_authenticode_output(
            "Valid\nCN=Basaltbytes LLC, O=Basaltbytes LLC\n",
            "Basaltbytes",
        )
        .expect("valid authenticode");
        assert!(matches!(
            parse_authenticode_output("NotSigned\n", "Basaltbytes"),
            Err(VerifyError::AuthenticodeFailed { .. })
        ));
        assert!(matches!(
            parse_authenticode_output("Valid\nCN=Untrusted Corp\n", "Basaltbytes"),
            Err(VerifyError::AuthenticodeFailed { .. })
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn verifies_real_adhoc_signed_macos_bundle_and_rejects_tampering() {
        let tmp = TempDir::new().expect("temp dir");
        let app = tmp.path().join("Usine.app");
        let macos_dir = app.join("Contents").join("MacOS");
        std::fs::create_dir_all(&macos_dir).expect("create bundle dirs");
        let bin_path = macos_dir.join("usine-rune");
        std::fs::copy("/usr/bin/true", &bin_path).expect("copy executable");
        let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>usine-rune</string>
  <key>CFBundleIdentifier</key>
  <string>dev.usine.desktop</string>
  <key>CFBundleShortVersionString</key>
  <string>0.10.0</string>
</dict>
</plist>"#;
        std::fs::write(app.join("Contents").join("Info.plist"), plist).expect("write plist");

        let sign = Command::new("/usr/bin/codesign")
            .args([
                "--force",
                "--deep",
                "--sign",
                "-",
                "--identifier",
                MACOS_BUNDLE_ID,
            ])
            .arg(&app)
            .output()
            .expect("run codesign");
        assert!(
            sign.status.success(),
            "codesign failed: {}",
            String::from_utf8_lossy(&sign.stderr)
        );

        verify_macos_bundle(&app, "0.10.0", MACOS_BUNDLE_ID, None, false)
            .expect("valid ad-hoc bundle passes");

        // Wrong expected version fails before codesign.
        assert!(matches!(
            verify_macos_bundle(&app, "0.11.0", MACOS_BUNDLE_ID, None, false),
            Err(VerifyError::BundleVersionMismatch { .. })
        ));

        // Wrong expected bundle id fails before codesign.
        assert!(matches!(
            verify_macos_bundle(&app, "0.10.0", "com.evil.app", None, false),
            Err(VerifyError::BundleIdMismatch { .. })
        ));

        // Tampering with a sealed file inside the signed bundle fails codesign --verify.
        let resources = app.join("Contents").join("Resources");
        std::fs::create_dir_all(&resources).expect("create Resources");
        std::fs::write(resources.join("tampered.txt"), b"injected").expect("tamper bundle");
        assert!(matches!(
            verify_macos_bundle(&app, "0.10.0", MACOS_BUNDLE_ID, None, false),
            Err(VerifyError::CodesignFailed { .. })
        ));
    }
}
