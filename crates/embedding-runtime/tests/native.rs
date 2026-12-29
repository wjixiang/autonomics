use autonomics_config::ConfigStore;
use embedding_runtime::*;
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use text_embedding::{EmbeddingGrant, EmbeddingInput, EmbeddingResolver, LibraryKind, Purpose};

async fn finished(host: &NativeRuntime) -> InstallJob {
    tokio::time::timeout(Duration::from_secs(240), async {
        loop {
            let j = host.status().job.unwrap();
            if j.finished() {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn invalid_inbox_never_runs_worker_or_installs() {
    let tmp = tempfile::tempdir().unwrap();
    let inbox = tmp.path().join("inbox");
    std::fs::create_dir(&inbox).unwrap();
    std::fs::write(inbox.join("tokenizer.json"), b"corrupt").unwrap();
    let host = Arc::new(NativeRuntime::new(
        tmp.path().to_owned(),
        std::env::current_exe().unwrap(),
        None,
    ));
    let job = host.install().unwrap();
    assert_eq!(host.install().unwrap().job_id, job.job_id);
    assert_eq!(
        finished(&host).await.error.as_deref(),
        Some("size_mismatch")
    );
    assert!(!host.status().installed);
    let job = host.install().unwrap();
    host.cancel(&job.job_id).unwrap();
    assert_eq!(finished(&host).await.phase, "cancelled");
}

#[tokio::test]
#[ignore = "needs the PR1 Q8 package and compiled native sidecar"]
async fn offline_lifecycle() {
    let assets = PathBuf::from(std::env::var_os("HARRIER_TEST_DIR").unwrap())
        .canonicalize()
        .unwrap();
    let tmp = tempfile::tempdir_in(&assets).unwrap();
    let inbox = tmp.path().join("inbox");
    std::fs::create_dir(&inbox).unwrap();
    for f in ["tokenizer.json", "harrier-q8_0.gguf"] {
        std::fs::hard_link(assets.join("package").join(f), inbox.join(f)).unwrap();
    }
    // Start with just the CPU binary next to the test gateway, like an
    // incomplete local release build. Never move the installed workers.
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let suffix = std::env::consts::EXE_SUFFIX;
    let name = format!("autonomics-embed-worker{suffix}");
    let exe = bin.join(&name);
    std::fs::hard_link(assets.join("worker").join(name), &exe).unwrap();
    let manager = EmbeddingManager::new(Arc::new(ConfigStore::open_in_memory().unwrap()))
        .with_native(NativeRuntime::new(tmp.path().to_owned(), exe, None));
    let host = manager.native().unwrap();
    assert!(!manager.catalog().presets[0].installed);
    let now = Instant::now();
    host.install().unwrap();
    let result = finished(host).await;
    println!("installation {:?} {:?}", result, now.elapsed());
    assert_eq!(result.phase, "ready");
    assert_eq!(result.bytes, result.total);
    let profile = manager
        .register(ProfileSettings {
            id: "test".into(),
            idle_timeout_secs: 2,
            ..Default::default()
        })
        .unwrap();
    let grant = EmbeddingGrant {
        profile: profile.pin(),
        library_id: "test".into(),
        kind: LibraryKind::Wiki,
        allow_query: true,
        allow_index: true,
        authorization_generation: 1,
    };
    let provider = manager
        .resolve(&grant, Purpose::Query)
        .await
        .unwrap()
        .provider;
    let a = EmbeddingInput::new("en", "single cell RNA sequencing");
    let b = EmbeddingInput::new("zh", "单细胞 RNA-seq");
    let c = EmbeddingInput::new("other", "The price of gold fell on the exchange.");
    let gpu = format!("autonomics-embed-worker-gpu{suffix}");
    let companion = assets.join("worker").join(&gpu);
    if companion.is_file() {
        host.probe(&profile).await.unwrap();
        let initial = host.status();
        assert_eq!(initial.active_device.as_deref(), Some("cpu"));
        assert_eq!(initial.gpu_fallback.as_deref(), Some("gpu_worker_missing"));
        assert!(!initial.gpu_worker_available);
        std::fs::hard_link(companion, bin.join(gpu)).unwrap();
    }
    let now = Instant::now();
    let v = provider.embed(&a).await.unwrap();
    println!("cold {:?}", now.elapsed());
    let pid = host.status().pid.unwrap();
    let now = Instant::now();
    let batch = provider.batch_embed(&[b, a, c]).await.unwrap();
    let sim = |id: &str| {
        v.vector
            .iter()
            .zip(&batch[id].vector)
            .map(|(x, y)| x * y)
            .sum::<f32>()
    };
    println!(
        "warm {:?}, self {}, zh {}, other {}",
        now.elapsed(),
        sim("en"),
        sim("zh"),
        sim("other")
    );
    assert!(sim("en") > 0.999 && sim("zh") > sim("other"));
    assert_eq!(host.status().pid, Some(pid));
    assert_eq!(host.uninstall().await, Err("model_busy"));
    assert!(
        provider
            .embed(&EmbeddingInput::new("big", " cat".repeat(513)))
            .await
            .is_err()
    );
    let device = host.status().active_device.unwrap();
    if device == "gpu" {
        assert!(host.status().gpu_fallback.is_none());
    }
    println!(
        "automatic device {device}, fallback {:?}",
        host.status().gpu_fallback
    );
    if let Ok(expected) = std::env::var("HARRIER_EXPECT_DEVICE") {
        assert_eq!(device, expected);
    }
    #[cfg(unix)]
    if device == "gpu" {
        // Terminate only this test's isolated companion and retry the same query.
        assert!(
            std::process::Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status()
                .unwrap()
                .success()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        host.probe(&profile).await.unwrap();
        let fallback = host.status();
        assert_eq!(fallback.active_device.as_deref(), Some("cpu"));
        assert!(fallback.gpu_fallback.is_some());
        assert_eq!(fallback.device_preference, DevicePreference::Auto);
        host.probe(&profile).await.unwrap();
        assert_eq!(host.status().pid, fallback.pid);
    }
    host.set_device(DevicePreference::Cpu).await.unwrap();
    assert_eq!(host.status().pid, None);
    let cpu = provider
        .embed(&EmbeddingInput::new("cpu", "single cell RNA sequencing"))
        .await
        .unwrap();
    assert_eq!(host.status().active_device.as_deref(), Some("cpu"));
    assert!(host.status().gpu_fallback.is_none());
    let cosine: f32 = v.vector.iter().zip(&cpu.vector).map(|(x, y)| x * y).sum();
    println!("CPU vs auto cosine {cosine}");
    assert!(cosine > 0.99);
    #[cfg(unix)]
    {
        let pid = host.status().pid.unwrap();
        assert!(
            std::process::Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status()
                .unwrap()
                .success()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(host.probe(&profile).await.is_err());
        host.probe(&profile).await.unwrap();
        assert_ne!(host.status().pid, Some(pid));
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(host.status().pid, None);
    host.uninstall().await.unwrap();
    assert!(!host.status().installed);
}

#[tokio::test]
#[ignore = "downloads the pinned Q8_0 model from Hugging Face and requires the compiled native sidecar"]
async fn huggingface_download_lifecycle() {
    let assets = PathBuf::from(std::env::var_os("HARRIER_TEST_DIR").unwrap())
        .canonicalize()
        .unwrap();
    let tmp = tempfile::tempdir_in(&assets).unwrap();
    let exe = assets.join("worker").join(format!(
        "autonomics-embed-worker{}",
        std::env::consts::EXE_SUFFIX
    ));
    let mirror = default_hf_mirror(std::env::var("HF_ENDPOINT").ok().as_deref());
    let manager = EmbeddingManager::new(Arc::new(ConfigStore::open_in_memory().unwrap()))
        .with_native(NativeRuntime::new(tmp.path().to_owned(), exe, Some(mirror)));
    let host = manager.native().unwrap();
    assert!(host.status().download_configured);
    assert!(!host.status().installed);
    let now = Instant::now();
    host.install().unwrap();
    let result = tokio::time::timeout(Duration::from_secs(600), async {
        loop {
            let j = host.status().job.unwrap();
            if j.finished() {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
    println!("hf installation {:?} {:?}", result, now.elapsed());
    assert_eq!(result.phase, "ready");
    assert_eq!(result.bytes, result.total);
    assert!(host.status().installed);
    let profile = manager.lookup(&manager.catalog().builtin_default).unwrap();
    let elapsed_ms = host.probe(&profile).await.unwrap();
    println!("hf probe ok in {elapsed_ms} ms");
    host.unload().await.unwrap();
    host.uninstall().await.unwrap();
    assert!(!host.status().installed);
}

#[tokio::test]
async fn removal_requires_unbound_libraries_and_a_free_lease() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("library.db");
    let db = turso::Builder::new_local(path.to_str().unwrap())
        .experimental_multiprocess_wal(cfg!(unix))
        .build()
        .await
        .unwrap();
    let conn = db.connect().unwrap();
    conn.execute_batch(text_embedding::resolver::BINDING_SCHEMA)
        .await
        .unwrap();
    conn.execute(
        "INSERT INTO semantic_binding_v2
         (singleton, library_id, authorization_generation, profile_id, profile_version, fields_json, revision)
         VALUES (1, 'local', 1, 'profile', 'version', '[]', 1)",
        (),
    )
    .await
    .unwrap();
    let host =
        NativeRuntime::new(tmp.path().to_owned(), PathBuf::new(), None).with_libraries(vec![path]);
    assert_eq!(host.uninstall().await, Err("model_referenced"));
    conn.execute("DELETE FROM semantic_binding_v2", ())
        .await
        .unwrap();
    let lock = std::fs::File::options()
        .write(true)
        .open(tmp.path().join("harrier.lock"))
        .unwrap();
    lock.try_lock().unwrap();
    assert_eq!(host.uninstall().await, Err("model_busy"));
    drop(lock);
    host.uninstall().await.unwrap();
}

#[tokio::test]
#[ignore = "needs the PR1 Q8 package and compiled native sidecar"]
async fn corrupted_or_oversized_frames_fail_closed() {
    use std::process::Stdio;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        process::Command,
    };
    let assets = PathBuf::from(std::env::var_os("HARRIER_TEST_DIR").unwrap());
    let exe = assets.join("worker").join(format!(
        "autonomics-embed-worker{}",
        std::env::consts::EXE_SUFFIX
    ));
    for words in [
        vec![1035u32],
        vec![6, 1, 1, 0, 2, 1944, 151645],
        vec![5, 1, 1, 2, 1, 151643],
    ] {
        let mut child = Command::new(&exe)
            .arg(assets.join("package/harrier-q8_0.gguf"))
            .arg("2")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut header = [0; 32];
        child
            .stdout
            .as_mut()
            .unwrap()
            .read_exact(&mut header)
            .await
            .unwrap();
        let frame: Vec<_> = words.into_iter().flat_map(u32::to_le_bytes).collect();
        child.stdin.take().unwrap().write_all(&frame).await.unwrap();
        let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(!status.success());
    }
}

#[tokio::test]
async fn device_preference_survives_restart_without_starting_inference() {
    let tmp = tempfile::tempdir().unwrap();
    let open = || NativeRuntime::new(tmp.path().to_owned(), tmp.path().join("cpu-worker"), None);
    let host = open();
    assert_eq!(host.status().device_preference, DevicePreference::Auto);
    host.set_device(DevicePreference::Cpu).await.unwrap();
    assert_eq!(open().status().device_preference, DevicePreference::Cpu);
    host.set_device(DevicePreference::Auto).await.unwrap();
    assert_eq!(open().status().device_preference, DevicePreference::Auto);
    assert!(host.status().pid.is_none());
    assert!(!host.status().gpu_worker_available);
}
