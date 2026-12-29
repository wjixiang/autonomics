//! Local, versioned profile registry. Only an explicit, authorized resolve
//! reaches a driver. The legacy Ollama JSON and library configs are separate.
mod catalog;
mod checked;
mod install;
mod native;
mod worker;
pub use catalog::*;
pub use install::InstallJob;
pub use native::{DevicePreference, DeviceSettings, NativeRuntime, RuntimeStatus};
use std::sync::Arc;

use async_trait::async_trait;
use autonomics_config::ConfigStore;
use text_embedding::{
    EmbeddingGrant, EmbeddingResolver, ProfileRef, Purpose, ResolveError, ResolvedEmbedding,
    TextEmbedder,
};

#[derive(Debug, thiserror::Error)]
pub enum RegistryError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("embedding profile version not found")]
    Missing,
    #[error("corrupt or incompatible embedding profile")]
    Corrupt,
    #[error(transparent)]
    Config(#[from] autonomics_config::ConfigError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

/// A driver is injected by the host, never selected by library-provided code,
/// a path, or an endpoint in an imported database.
#[async_trait]
pub trait ManagedDriver: Send + Sync {
    /// Read only local installation state. Do not load the model or contact a server.
    fn installed(&self, preset: &EmbeddingPreset) -> bool;

    async fn connect(
        &self,
        profile: &EmbeddingProfile,
        grant: &EmbeddingGrant,
        purpose: Purpose,
    ) -> Result<Arc<dyn TextEmbedder>, ResolveError>;
}

pub struct EmbeddingManager {
    store: Arc<ConfigStore>,
    preset: EmbeddingPreset,
    builtin: EmbeddingProfile,
    native: Option<Arc<NativeRuntime>>,
    driver: Option<Arc<dyn ManagedDriver>>,
}

impl EmbeddingManager {
    pub fn new(store: Arc<ConfigStore>) -> Self {
        let preset = catalog::harrier();
        let builtin = EmbeddingProfile::new(ProfileSettings::default(), &preset)
            .expect("built-in Harrier profile is valid");
        Self {
            store,
            preset,
            builtin,
            native: None,
            driver: None,
        }
    }

    pub fn with_driver(mut self, driver: Arc<dyn ManagedDriver>) -> Self {
        self.native = None;
        self.driver = Some(driver);
        self
    }

    pub fn with_native(mut self, native: NativeRuntime) -> Self {
        let native = Arc::new(native);
        self.driver = Some(native.clone());
        self.native = Some(native);
        self
    }
    pub fn native(&self) -> Option<&Arc<NativeRuntime>> {
        self.native.as_ref()
    }

    pub fn catalog(&self) -> EmbeddingCatalog {
        let mut preset = self.preset.clone();
        preset.install_allowed = self.native().is_some_and(|n| n.status().install_allowed);
        preset.installed = self.driver.as_ref().is_some_and(|d| d.installed(&preset));
        EmbeddingCatalog {
            presets: vec![preset],
            builtin_default: self.builtin.pin(),
        }
    }

    /// A repeated registration is idempotent. Changing execution limits
    /// creates a new immutable version and never moves the default.
    pub fn register(&self, settings: ProfileSettings) -> Result<EmbeddingProfile, RegistryError> {
        if settings.id.starts_with("managed.") {
            return Err(RegistryError::Invalid("reserved embedding profile id"));
        }
        let profile = EmbeddingProfile::new(settings, &self.preset)?;
        let pin = profile.pin();
        let json = serde_json::to_string(&profile.settings)?;
        self.store.with_conn(move |db| async move {
            let conn = db.connect().await?;
            conn.execute(
                "INSERT OR IGNORE INTO embedding_profiles (id, version, settings_json)
                 VALUES (?1, ?2, ?3)",
                turso::params![pin.id, pin.version, json],
            )
            .await?;
            Ok(())
        })?;
        self.lookup(&profile.pin())
    }

    fn decode(&self, pin: &ProfileRef, json: &str) -> Result<EmbeddingProfile, RegistryError> {
        let settings: ProfileSettings =
            serde_json::from_str(json).map_err(|_| RegistryError::Corrupt)?;
        let profile =
            EmbeddingProfile::new(settings, &self.preset).map_err(|_| RegistryError::Corrupt)?;
        if profile.pin() != *pin || pin.id.starts_with("managed.") {
            return Err(RegistryError::Corrupt);
        }
        Ok(profile)
    }

    pub fn lookup(&self, pin: &ProfileRef) -> Result<EmbeddingProfile, RegistryError> {
        if pin == &self.builtin.pin() {
            return Ok(self.builtin.clone());
        }
        let key = pin.clone();
        let json = self
            .store
            .with_conn(move |db| async move {
                let conn = db.connect().await?;
                let mut rows = conn
                    .query(
                        "SELECT settings_json FROM embedding_profiles WHERE id=?1 AND version=?2",
                        turso::params![key.id, key.version],
                    )
                    .await?;
                rows.next()
                    .await?
                    .map(|row| row.get::<String>(0))
                    .transpose()
            })?
            .ok_or(RegistryError::Missing)?;
        self.decode(pin, &json)
    }

    pub fn profiles(&self) -> Result<EmbeddingProfiles, RegistryError> {
        let (stored, selected) = self.store.with_conn(|db| async move {
            let conn = db.connect().await?;
            let mut selected = conn.query(
                "SELECT profile_id, profile_version FROM embedding_preferences WHERE singleton = 1",
                (),
            ).await?;
            let pin = if let Some(row) = selected.next().await? {
                Some(ProfileRef {
                    id: row.get(0)?,
                    version: row.get(1)?,
                })
            } else {
                None
            };
            drop(selected);
            let mut rows = conn.query(
                "SELECT id, version, settings_json FROM embedding_profiles ORDER BY id, version",
                (),
            ).await?;
            let mut profiles = vec![];
            while let Some(row) = rows.next().await? {
                profiles.push((
                    ProfileRef {
                        id: row.get(0)?,
                        version: row.get(1)?,
                    },
                    row.get::<String>(2)?,
                ));
            }
            Ok((profiles, pin))
        })?;
        let mut profiles = vec![self.builtin.clone()];
        for (pin, json) in stored {
            profiles.push(self.decode(&pin, &json)?);
        }
        let default_profile = selected.unwrap_or_else(|| self.builtin.pin());
        if !profiles
            .iter()
            .any(|profile| profile.pin() == default_profile)
        {
            return Err(RegistryError::Missing);
        }
        Ok(EmbeddingProfiles {
            profiles,
            default_profile,
        })
    }

    pub fn set_default(&self, pin: &ProfileRef) -> Result<(), RegistryError> {
        self.lookup(pin)?;
        let pin = pin.clone();
        self.store.with_conn(move |db| async move {
            let conn = db.connect().await?;
            conn.execute(
                "INSERT OR REPLACE INTO embedding_preferences(singleton, profile_id, profile_version)
                 VALUES(1, ?1, ?2)",
                turso::params![pin.id, pin.version],
            ).await?;
            Ok(())
        })?;
        Ok(())
    }
}

#[async_trait]
impl EmbeddingResolver for EmbeddingManager {
    fn describe(&self, pin: &ProfileRef) -> Result<(String, usize, usize), ResolveError> {
        let p = self.lookup(pin).map_err(|_| ResolveError::UnknownProfile)?;
        if !self
            .driver
            .as_ref()
            .is_some_and(|d| d.installed(&self.preset))
        {
            return Err(ResolveError::ModelMissing);
        }
        if self
            .native
            .as_ref()
            .is_some_and(|n| !n.status().worker_available)
        {
            return Err(ResolveError::Unavailable);
        }
        Ok((
            p.space_id,
            self.preset.dimensions,
            self.preset.max_input_tokens,
        ))
    }
    fn approvals(&self, scope: &str) -> Result<Vec<String>, ResolveError> {
        self.store
            .meta(&format!("embedding.binding.{scope}"))
            .map_err(|_| ResolveError::RegistryUnavailable)?
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|_| ResolveError::RegistryUnavailable)
            .map(Option::unwrap_or_default)
    }
    fn set_approvals(&self, scope: &str, allowed: &[String]) -> Result<(), ResolveError> {
        let key = format!("embedding.binding.{scope}");
        let value =
            serde_json::to_string(allowed).map_err(|_| ResolveError::RegistryUnavailable)?;
        self.store
            .with_conn(move |db| async move {
                db.connect()
                    .await?
                    .execute(
                        "INSERT OR REPLACE INTO config_meta(key,value) VALUES(?1,?2)",
                        (key, value),
                    )
                    .await?;
                Ok(())
            })
            .map_err(|_| ResolveError::RegistryUnavailable)
    }

    async fn resolve(
        &self,
        grant: &EmbeddingGrant,
        purpose: Purpose,
    ) -> Result<ResolvedEmbedding, ResolveError> {
        grant.check(grant.kind, purpose)?;
        let profile = self.lookup(&grant.profile).map_err(|err| match err {
            RegistryError::Missing => ResolveError::UnknownProfile,
            RegistryError::Corrupt => ResolveError::IdentityMismatch,
            _ => ResolveError::RegistryUnavailable,
        })?;
        let driver = self
            .driver
            .as_ref()
            .filter(|d| d.installed(&self.preset))
            .ok_or(ResolveError::ModelMissing)?;
        let provider = driver.connect(&profile, grant, purpose).await?;
        if provider.signature() != profile.space_id {
            return Err(ResolveError::IdentityMismatch);
        }
        Ok(ResolvedEmbedding {
            provider: Arc::new(checked::CheckedProvider {
                inner: provider,
                space_id: profile.space_id,
                dimensions: self.preset.dimensions,
            }),
            dimensions: self.preset.dimensions,
            max_input_tokens: self.preset.max_input_tokens,
        })
    }
}
