//! Host-selected providers. A profile reference is not permission to run it.
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::TextEmbedder;

/// Exact immutable profile, never a moving "latest" alias.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ProfileRef {
    pub id: String,
    pub version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LibraryKind {
    Bibliography,
    Wiki,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Query,
    Index,
}

/// Supplied by the trusted host after checking the library binding. This is
/// deliberately not a wire type or a document read from a portable database.
#[derive(Debug, Clone)]
pub struct EmbeddingGrant {
    pub library_id: String,
    pub kind: LibraryKind,
    pub profile: ProfileRef,
    pub authorization_generation: u64,
    pub allow_query: bool,
    pub allow_index: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    #[error("embedding resolver unavailable")]
    Unavailable,
    #[error("embedding operation is not authorized")]
    Denied,
    #[error("embedding profile not found")]
    UnknownProfile,
    #[error("embedding model is not installed")]
    ModelMissing,
    #[error("embedding model identity mismatch")]
    IdentityMismatch,
    #[error("embedding registry unavailable")]
    RegistryUnavailable,
}

/// Input budget includes the instruction, prefixes and special tokens.
pub struct ResolvedEmbedding {
    pub provider: Arc<dyn TextEmbedder>,
    pub dimensions: usize,
    pub max_input_tokens: usize,
}

#[async_trait]
pub trait EmbeddingResolver: Send + Sync {
    /// Local metadata only. A plan must never load weights or contact a model.
    fn describe(&self, _profile: &ProfileRef) -> Result<(String, usize, usize), ResolveError> {
        Err(ResolveError::Unavailable)
    }
    /// The host stores approved binding fingerprints outside portable libraries.
    fn approvals(&self, _scope: &str) -> Result<Vec<String>, ResolveError> {
        Ok(vec![])
    }
    fn set_approvals(&self, _scope: &str, _allowed: &[String]) -> Result<(), ResolveError> {
        Err(ResolveError::Denied)
    }

    async fn resolve(
        &self,
        grant: &EmbeddingGrant,
        purpose: Purpose,
    ) -> Result<ResolvedEmbedding, ResolveError>;
}

impl EmbeddingGrant {
    pub fn check(&self, kind: LibraryKind, purpose: Purpose) -> Result<(), ResolveError> {
        let allowed = match purpose {
            Purpose::Query => self.allow_query,
            Purpose::Index => self.allow_index,
        };
        if !allowed
            || self.kind != kind
            || self.library_id.trim().is_empty()
            || self.authorization_generation == 0
        {
            return Err(ResolveError::Denied);
        }
        Ok(())
    }
}

/// An absent row means unbound. A portable binding alone never grants access.
pub const BINDING_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS semantic_binding_v2 (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    library_id TEXT NOT NULL,
    authorization_generation INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    profile_id TEXT NOT NULL,
    profile_version TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    active_generation TEXT,
    target_generation TEXT,
    preferred_mode TEXT NOT NULL DEFAULT 'lexical',
    revision INTEGER NOT NULL
);";
