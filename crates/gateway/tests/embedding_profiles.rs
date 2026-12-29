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

#[tokio::test]
async fn managed_runtime_is_lazy_and_requires_pinned_installation() {
    let host = start_test_gateway().await;
    let client = host.client();
    let status = client.embedding_runtime().await.unwrap();
    assert!(!status.installed && status.pid.is_none() && status.job.is_none());
    let url = format!("http://{}/api/v1/embedding/runtime", host.addr);
    let http = reqwest::Client::new();
    let change = || {
        http.put(&url)
            .json(&serde_json::json!({"device_preference":"cpu"}))
    };
    assert_eq!(change().send().await.unwrap().status(), 401);
    let updated: serde_json::Value = change()
        .bearer_auth(&host.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["device_preference"], "cpu");
    assert!(updated["active_device"].is_null());
    assert_eq!(
        http.put(&url)
            .bearer_auth(&host.token)
            .json(&serde_json::json!({"device_preference":"invalid"}))
            .send()
            .await
            .unwrap()
            .status(),
        422
    );
    let mut pin = client.embedding_catalog().await.unwrap().builtin_default;
    assert_eq!(
        client.probe_embedding(&pin).await.unwrap_err().status(),
        Some(404)
    );
    assert!(client.unload_embedding().await.unwrap().pid.is_none());
    assert_eq!(
        client
            .cancel_embedding("unknown")
            .await
            .unwrap_err()
            .status(),
        Some(404)
    );
    assert!(!client.remove_embedding(&pin).await.unwrap().installed);
    pin.version.clear();
    assert_eq!(
        client.install_embedding(&pin).await.unwrap_err().status(),
        Some(404)
    );
    assert_eq!(
        client.remove_embedding(&pin).await.unwrap_err().status(),
        Some(409)
    );
    assert!(client.embedding_runtime().await.unwrap().job.is_none());
    host.stop().await;
}
