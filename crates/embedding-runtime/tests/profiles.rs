use autonomics_config::ConfigStore;
use embedding_runtime::*;
use std::sync::Arc;
use text_embedding::{EmbeddingGrant, EmbeddingResolver, LibraryKind, Purpose, ResolveError};

#[test]
fn immutable_versions_survive_restart_and_preserve_legacy_json() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("config.db");
    let store = Arc::new(ConfigStore::open(&path).unwrap());
    let legacy = r#"{"enabled":false,"model":"previous"}"#;
    store.save_embedding_settings(legacy.to_owned()).unwrap();
    let manager = EmbeddingManager::new(store);
    let builtin = manager.catalog().builtin_default;
    assert_eq!(builtin.id, HARRIER);
    assert_eq!(manager.profiles().unwrap().default_profile, builtin);
    let mut settings = ProfileSettings {
        id: "laptop".into(),
        ..Default::default()
    };
    let original = manager.register(settings.clone()).unwrap();
    assert_eq!(manager.register(settings.clone()).unwrap(), original);
    manager.set_default(&original.pin()).unwrap();
    settings.cpu_threads = 2;
    let updated = manager.register(settings).unwrap();
    assert_ne!(original.version, updated.version);
    assert_eq!(original.space_id, updated.space_id);
    drop(manager);
    let store = Arc::new(ConfigStore::open(&path).unwrap());
    let manager = EmbeddingManager::new(store.clone());
    let result = manager.profiles().unwrap();
    assert_eq!(result.profiles.len(), 3);
    assert_eq!(result.default_profile, original.pin());
    assert_eq!(manager.lookup(&original.pin()).unwrap(), original);
    manager.set_default(&builtin).unwrap();
    assert_eq!(manager.profiles().unwrap().default_profile, builtin);
    assert_eq!(store.embedding_settings().unwrap().unwrap(), legacy);
}

#[tokio::test]
async fn missing_invalid_and_corrupt_profiles_never_fall_back() {
    let store = Arc::new(ConfigStore::open_in_memory().unwrap());
    let manager = EmbeddingManager::new(store.clone());
    let settings = ProfileSettings {
        id: "local".into(),
        ..Default::default()
    };
    for bad in [
        ProfileSettings::default(),
        ProfileSettings {
            batch_size: 0,
            ..settings.clone()
        },
        ProfileSettings {
            preset_id: "unknown".into(),
            ..settings.clone()
        },
        ProfileSettings {
            id: "../local".into(),
            ..settings.clone()
        },
    ] {
        assert!(matches!(
            manager.register(bad),
            Err(RegistryError::Invalid(_))
        ));
    }
    let mut grant = EmbeddingGrant {
        library_id: "abc".into(),
        kind: LibraryKind::Wiki,
        authorization_generation: 1,
        allow_index: true,
        allow_query: false,
        profile: manager.catalog().builtin_default,
    };
    assert!(matches!(
        manager.resolve(&grant, Purpose::Index).await,
        Err(ResolveError::ModelMissing)
    ));
    grant.profile.version.clear();
    assert!(matches!(
        manager.set_default(&grant.profile),
        Err(RegistryError::Missing)
    ));
    assert!(matches!(
        manager.resolve(&grant, Purpose::Index).await,
        Err(ResolveError::UnknownProfile)
    ));
    grant.profile = manager.register(settings).unwrap().pin();
    store
        .with_conn(|db| async move {
            db.connect()
                .await?
                .execute("UPDATE embedding_profiles SET settings_json='{}'", ())
                .await?;
            Ok(())
        })
        .unwrap();
    assert!(matches!(
        manager.resolve(&grant, Purpose::Index).await,
        Err(ResolveError::IdentityMismatch)
    ));
}
