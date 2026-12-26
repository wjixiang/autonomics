//! Protocol types for the desktop browser bridge.
//!
//! The bridge is the loopback HTTP server that the Autonomics Electron shell
//! runs (`apps/gui/electron/agent-browser/`). Clients send one command per
//! `POST /v1/command` and receive an envelope that is either a result or a
//! typed error. Both the `autonomics browser` CLI and the `desktop_browser`
//! MCP tool speak this protocol.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version understood by this client.
pub const PROTOCOL: u32 = 1;

/// File inside the state dir that names the bridge's port, token and pid.
pub const DESCRIPTOR_FILE: &str = "electron-browser.json";

/// Agent identity prefix used by ACP sessions (`acp:<session id>`).
pub const ACP_AGENT_PREFIX: &str = "acp:";

/// Environment variable that ACP sessions carry with their session id.
pub const SESSION_ID_ENV: &str = "AUTONOMICS_SESSION_ID";

pub mod code {
    //! Error codes reported by the bridge, plus the two the client raises
    //! itself (`bridge_unavailable` and `bridge_transport`).

    pub const BRIDGE_UNAVAILABLE: &str = "bridge_unavailable";
    pub const BRIDGE_TRANSPORT: &str = "bridge_transport";
    pub const NOT_SHARED: &str = "browser_not_shared";
    pub const SHARE_REVOKED: &str = "browser_share_revoked";
    pub const NO_TAB: &str = "browser_no_tab";
    pub const TARGET_AMBIGUOUS: &str = "browser_target_ambiguous";
    pub const TAB_NOT_FOUND: &str = "browser_tab_not_found";
    pub const STALE_REF: &str = "browser_stale_ref";
    pub const ELEMENT_NOT_INTERACTABLE: &str = "browser_element_not_interactable";
    pub const PAGE_LOADING: &str = "browser_page_loading";
    pub const DIALOG_OPEN: &str = "browser_dialog_open";
    pub const USER_BUSY: &str = "browser_user_busy";
    pub const URL_MISMATCH: &str = "browser_url_mismatch";
    pub const BUSY: &str = "browser_busy";
    pub const INVALID_ARGUMENT: &str = "invalid_argument";
}

/// Contents of `<state_dir>/electron-browser.json`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct BridgeDescriptor {
    pub protocol: u32,
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

/// One command sent to the bridge.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommandRequest<'a> {
    pub agent: &'a str,
    pub command: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<&'a str>,
    /// Command-specific arguments. Must be a JSON object or absent.
    #[serde(skip_serializing_if = "Value::is_null")]
    pub args: Value,
    /// Substring the page URL must contain; mismatch fails with
    /// `browser_url_mismatch` instead of acting on a different page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_url: Option<&'a str>,
    pub timeout_ms: u64,
}

/// Typed error returned inside a failed envelope.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BridgeError {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub next_steps: Vec<String>,
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// Response envelope.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandResponse {
    pub ok: bool,
    #[serde(default)]
    pub result: Value,
    #[serde(default)]
    pub effects: Value,
    #[serde(default)]
    pub error: Option<BridgeError>,
}

/// Why a command did not produce an envelope from the bridge.
#[derive(Debug, thiserror::Error)]
pub enum BridgeFailure {
    /// No descriptor, a stale one (process gone), a wrong token, or the
    /// bridge hung up. The CLI exits with code 3 for this.
    #[error("{0}")]
    Unavailable(String),
    /// The bridge answered something that is not a protocol envelope.
    #[error("{0}")]
    Transport(String),
}

impl BridgeFailure {
    /// Exit code the CLI uses for this failure.
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Unavailable(_) => 3,
            Self::Transport(_) => 1,
        }
    }
}

/// Build the agent identity the bridge expects for an ACP session.
pub fn acp_agent(session_id: &str) -> String {
    format!("{ACP_AGENT_PREFIX}{session_id}")
}

/// Resolve the caller identity: an explicit value, else the ACP session id.
pub fn resolve_agent(explicit: Option<&str>) -> Option<String> {
    match explicit {
        Some(agent) if !agent.is_empty() => Some(agent.to_owned()),
        _ => std::env::var(SESSION_ID_ENV)
            .ok()
            .filter(|id| !id.trim().is_empty())
            .map(|id| acp_agent(id.trim())),
    }
}

/// Decode standard base64 (ignoring ASCII whitespace), used for PNG screenshots.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = [0u8; 4];
    let mut len = 0usize;
    let mut pad = 0usize;

    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            pad += 1;
            buf[len] = 0;
            len += 1;
        } else {
            if pad > 0 {
                return Err("unexpected data after base64 padding".into());
            }
            let val = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return Err(format!("invalid base64 byte: 0x{byte:02x}")),
            };
            buf[len] = val;
            len += 1;
        }
        if len == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            if pad < 2 {
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            if pad < 1 {
                out.push((buf[2] << 6) | buf[3]);
            }
            len = 0;
            pad = 0;
        }
    }
    if len != 0 {
        return Err("truncated base64 input".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_standard_base64() {
        assert_eq!(decode_base64("").unwrap(), b"");
        assert_eq!(decode_base64("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64("Zm9v").unwrap(), b"foo");
        assert_eq!(decode_base64("aGVsbG8=\n").unwrap(), b"hello");
        assert!(decode_base64("!!!").is_err());
    }
}
