use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ContextTelemetry;

/// Metadata for the archived session originally bound to an agent.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextInfo {
    pub id: Uuid,
    pub title: Option<String>,
    pub created_at: i64,
    pub last_active: i64,
    #[serde(default)]
    pub telemetry: ContextTelemetry,
    /// Parent session when this conversation was forked from another one
    /// (history-record lineage).
    #[serde(default)]
    pub parent_session_id: Option<Uuid>,
    /// ID of the parent transcript message through which this session was
    /// forked. `None` means a whole-session fork or a new root conversation.
    #[serde(default)]
    pub fork_point_message_id: Option<String>,
}
