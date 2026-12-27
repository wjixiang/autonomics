use gateway::{proto::ProfileSettings, testing::start_test_gateway};

#[tokio::test]
async fn authenticated_profile_selection_is_independent_of_ollama() {
    let gateway = start_test_gateway().await;
    let client = gateway.client();
    let url = format!("http://{}/api/v1/embedding/catalog", gateway.addr);
    assert_eq!(reqwest::get(url).await.unwrap().status(), 401);
    let legacy = serde_json::to_value(client.embedding_config().await.unwrap()).unwrap();
    let catalog = client.embedding_catalog().await.unwrap();
    assert_eq!(catalog.presets[0].dimensions, 1024);
    assert!(!catalog.presets[0].installed);
    assert_eq!(
        client.embedding_profiles().await.unwrap().default_profile,
        catalog.builtin_default
    );
    let mut settings = ProfileSettings::default();
    assert!(client.register_embedding_profile(&settings).await.is_err());
    settings.id = "workstation".into();
    let profile = client.register_embedding_profile(&settings).await.unwrap();
    let pin = profile.pin();
    assert_eq!(
        client.set_default_embedding_profile(&pin).await.unwrap(),
        pin
    );
    assert_eq!(
        gateway.infra.embeddings.profiles().unwrap().default_profile,
        pin
    );
    assert_eq!(
        serde_json::to_value(client.embedding_config().await.unwrap()).unwrap(),
        legacy
    );
    gateway.stop().await;
}
