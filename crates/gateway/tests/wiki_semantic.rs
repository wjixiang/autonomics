use gateway::testing::start_test_gateway;

#[tokio::test]
async fn wiki_v2_uses_gateway_auth_without_changing_legacy_routes() {
    let host = start_test_gateway().await;
    let client = host.client();
    let root = format!("http://{}/api/v1/wiki/search", host.addr);
    let http = reqwest::Client::new();
    assert_eq!(
        http.get(format!("{root}/semantic/v2"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    for suffix in ["v2", "semantic/v2/plan", "semantic/v2/maintenance"] {
        assert_eq!(
            http.post(format!("{root}/{suffix}"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
    }
    assert!(client.wiki_search("missing", 5).await.unwrap().is_empty());
    let request =
        serde_json::from_value(serde_json::json!({"query":"missing","mode":"lexical"})).unwrap();
    assert_eq!(
        client.wiki_search_v2(&request).await.unwrap()["effective_mode"],
        "lexical"
    );
    assert_eq!(
        client.wiki_semantic_status().await.unwrap()["phase"],
        "unbound"
    );
    let missing_revision = http
        .put(format!("{root}/semantic/v2"))
        .bearer_auth(&host.token)
        .json(&serde_json::json!({"plan_id":"expired"}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_revision.status(), 428);
    let stale = http
        .put(format!("{root}/semantic/v2"))
        .bearer_auth(&host.token)
        .header("If-Match", "\"0\"")
        .json(&serde_json::json!({"plan_id":"expired"}))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), 409);
    let entry: serde_json::Value = http
        .post(format!("http://{}/api/v1/wiki/entries", host.addr))
        .bearer_auth(&host.token)
        .json(&serde_json::json!({"title":"Index test","content":"Text"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let endpoint = format!(
        "{root}/semantic/v2/entries/{}",
        entry["id"].as_str().unwrap()
    );
    assert_eq!(http.get(&endpoint).send().await.unwrap().status(), 401);
    assert_eq!(http.post(&endpoint).send().await.unwrap().status(), 401);
    let view: serde_json::Value = http
        .get(&endpoint)
        .bearer_auth(&host.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(view["phase"], "unbound");
    assert_eq!(
        http.post(&endpoint)
            .bearer_auth(&host.token)
            .send()
            .await
            .unwrap()
            .status(),
        428
    );
    assert_eq!(
        http.post(&endpoint)
            .bearer_auth(&host.token)
            .header("If-Match", "0")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    host.stop().await;
}
