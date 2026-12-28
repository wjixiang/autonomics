//! The local catalog is compiled in. Reading it does not inspect files or call a service.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use text_embedding::ProfileRef;
use utoipa::ToSchema;

use crate::RegistryError;

pub const HARRIER: &str = "managed.harrier-oss-v1-0.6b";
pub const HARRIER_HF_REPO: &str = "wjixiang/harrier-oss-v1-0.6b-gguf";
pub const HARRIER_HF_REVISION: &str = "fc8db57e318b11d161b1de20339c1b95d0c24f35";
pub const DEFAULT_HF_ENDPOINT: &str = "https://huggingface.co";

pub fn default_hf_mirror(endpoint: Option<&str>) -> String {
    let base = endpoint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_HF_ENDPOINT)
        .trim_end_matches('/');
    format!("{base}/{HARRIER_HF_REPO}/resolve/{HARRIER_HF_REVISION}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EmbeddingPreset {
    pub preset_id: String,
    pub model: String,
    pub license: String,
    pub pooling: String,
    pub normalization: String,
    pub distance: String,
    pub revision: String,
    pub quantization: String,
    pub weights_sha256: String,
    pub tokenizer_sha256: String,
    pub model_bytes: u64,
    pub dimensions: usize,
    pub max_input_tokens: usize,
    pub space_id: String,
    #[serde(default)]
    pub install_allowed: bool,
    pub installed: bool,
}

/// Output identity excludes execution limits and the profile's display name.
pub(crate) fn harrier() -> EmbeddingPreset {
    let weights = "bd3f9c6d3638b3070e15f3860a6f6f787583925bccd4a68390ac83679b862d29";
    let tokenizer = "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a";
    let signature = format!(
        "harrier-v1/{weights}/{tokenizer}/gguf-q8_0/llama-b13729/eot-151643/last/l2/f32/1024"
    );
    EmbeddingPreset {
        preset_id: HARRIER.into(),
        license: "MIT".into(),
        pooling: "last".into(),
        normalization: "l2".into(),
        distance: "cosine".into(),
        model: "microsoft/harrier-oss-v1-0.6b".into(),
        revision: "f9b9dc8d367d443f2479d27aa5d8d2850c0774ee".into(),
        quantization: "Q8_0".into(),
        weights_sha256: weights.into(),
        tokenizer_sha256: tokenizer.into(),
        model_bytes: 639_453_792,
        dimensions: 1024,
        max_input_tokens: 512,
        space_id: format!("sha256:{:x}", Sha256::digest(signature)),
        installed: false,
        install_allowed: false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ProfileSettings {
    pub id: String,
    pub preset_id: String,
    pub cpu_threads: u32,
    pub batch_size: u32,
    pub idle_timeout_secs: u32,
}

impl Default for ProfileSettings {
    fn default() -> Self {
        Self {
            id: HARRIER.into(),
            preset_id: HARRIER.into(),
            cpu_threads: 8,
            batch_size: 4,
            idle_timeout_secs: 300,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EmbeddingProfile {
    pub settings: ProfileSettings,
    pub version: String,
    pub space_id: String,
}

impl EmbeddingProfile {
    pub fn pin(&self) -> ProfileRef {
        ProfileRef {
            id: self.settings.id.clone(),
            version: self.version.clone(),
        }
    }

    pub(crate) fn new(
        settings: ProfileSettings,
        preset: &EmbeddingPreset,
    ) -> Result<Self, RegistryError> {
        let id = &settings.id;
        if id.is_empty()
            || id.len() > 64
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err(RegistryError::Invalid("invalid profile id"));
        }
        if settings.preset_id != preset.preset_id {
            return Err(RegistryError::Invalid("unknown managed preset"));
        }
        if !(1..=8).contains(&settings.cpu_threads)
            || !(1..=4).contains(&settings.batch_size)
            || !(1..=86400).contains(&settings.idle_timeout_secs)
        {
            return Err(RegistryError::Invalid("invalid embedding execution limits"));
        }
        let bytes = serde_json::to_vec(&(
            "profile-v1",
            &settings,
            &preset.space_id,
            preset.max_input_tokens,
        ))?;
        Ok(Self {
            settings,
            version: format!("{:x}", Sha256::digest(bytes)),
            space_id: preset.space_id.clone(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct EmbeddingCatalog {
    pub presets: Vec<EmbeddingPreset>,
    pub builtin_default: ProfileRef,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct EmbeddingProfiles {
    pub profiles: Vec<EmbeddingProfile>,
    /// Suggested selection for new libraries. Does not activate a binding.
    pub default_profile: ProfileRef,
}
