//! The catalog, including both trusted digests, is pinned in the application.
//! Neither the offline inbox nor an HTTPS mirror can supply a manifest or code.
use crate::{
    EmbeddingPreset,
    native::{LOAD, NativeRuntime, Result, TOKEN_BYTES, TOKENIZER, WEIGHTS},
    worker::Worker,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct InstallJob {
    pub job_id: String,
    pub phase: String,
    pub bytes: u64,
    pub total: u64,
    pub error: Option<String>,
}

pub(super) struct Job(Mutex<InstallJob>);
impl Job {
    pub fn snapshot(&self) -> InstallJob {
        self.0.lock().unwrap().clone()
    }
    fn phase(&self, phase: &str) -> Result<()> {
        let mut j = self.0.lock().unwrap();
        if j.phase == "cancelling" {
            return Err("cancelled");
        }
        j.phase = phase.into();
        Ok(())
    }
    fn progress(&self, n: u64) -> Result<()> {
        let mut j = self.0.lock().unwrap();
        if j.phase == "cancelling" {
            return Err("cancelled");
        }
        j.bytes += n;
        Ok(())
    }
}
impl InstallJob {
    pub fn finished(&self) -> bool {
        matches!(self.phase.as_str(), "ready" | "cancelled" | "failed")
    }
}

fn files(p: &EmbeddingPreset) -> [(&'static str, u64, &str); 2] {
    [
        (TOKENIZER, TOKEN_BYTES, &p.tokenizer_sha256),
        (WEIGHTS, p.model_bytes, &p.weights_sha256),
    ]
}

pub(super) async fn verify(dir: &Path, p: &EmbeddingPreset) -> Result<()> {
    let dir = dir.to_owned();
    let p = p.clone();
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut buf = vec![0; 1024 * 1024];
        for (name, size, digest) in files(&p) {
            let path = dir.join(name);
            let meta = path.symlink_metadata().map_err(|_| "file_missing")?;
            if !meta.is_file() || meta.len() != size {
                return Err("size_mismatch");
            }
            let mut file = std::fs::File::open(path).map_err(|_| "read_failed")?;
            let mut sha = Sha256::new();
            loop {
                let n = file.read(&mut buf).map_err(|_| "read_failed")?;
                if n == 0 {
                    break;
                }
                sha.update(&buf[..n]);
            }
            if format!("{:x}", sha.finalize()) != digest {
                return Err("digest_mismatch");
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| "verification_failed")?
}

impl NativeRuntime {
    pub fn install(self: &Arc<Self>) -> Result<InstallJob> {
        let mut current = self.job.lock().unwrap();
        if let Some(j) = current.as_ref() {
            let snap = j.snapshot();
            if !snap.finished() {
                return Ok(snap);
            }
        }
        if !self.rollout_open {
            return Err("installation_paused");
        }
        if !self.paths.available() {
            return Err("worker_missing");
        }
        let lease = self.paths.lease()?;
        let job = Arc::new(Job(Mutex::new(InstallJob {
            job_id: uuid::Uuid::new_v4().to_string(),
            phase: "queued".into(),
            bytes: 0,
            total: self.paths.model.model_bytes + TOKEN_BYTES,
            error: None,
        })));
        *current = Some(job.clone());
        let snap = job.snapshot();
        let host = self.clone();
        tokio::spawn(async move {
            let result = host.publish(&job).await;
            if result.is_err() {
                let stage = host
                    .paths
                    .root
                    .join("staging")
                    .join(&host.paths.model.weights_sha256);
                let _ = fs::remove_dir_all(stage).await;
            }
            let mut state = job.0.lock().unwrap();
            drop(lease);
            state.phase = match result {
                Ok(()) => "ready",
                Err("cancelled") => "cancelled",
                Err(e) => {
                    state.error = Some(e.into());
                    "failed"
                }
            }
            .into();
        });
        Ok(snap)
    }

    pub fn cancel(&self, id: &str) -> Result<InstallJob> {
        let current = self.job.lock().unwrap();
        let mut state = current.as_ref().ok_or("unknown_job")?.0.lock().unwrap();
        if state.job_id != id {
            return Err("unknown_job");
        }
        if state.phase == "publishing" {
            return Err("model_busy");
        }
        if !state.finished() {
            state.phase = "cancelling".into();
        }
        Ok(state.clone())
    }

    async fn publish(&self, job: &Job) -> Result<()> {
        let paths = &self.paths;
        let dest = paths.artifact();
        let stage = paths.root.join("staging").join(&paths.model.weights_sha256);
        if paths.installed() {
            job.phase("verifying")?;
            if verify(&dest, &paths.model).await.is_ok() {
                job.progress(paths.model.model_bytes + TOKEN_BYTES)?;
                return self.smoke(job, &dest).await;
            }
        }
        let inbox = paths.root.join("inbox");
        let local = inbox.exists();
        if !local && paths.mirror.is_none() {
            return Err("offline_package_missing");
        }
        job.phase(if local { "copying" } else { "downloading" })?;
        if stage.exists() {
            fs::remove_dir_all(&stage)
                .await
                .map_err(|_| "storage_unavailable")?;
        }
        fs::create_dir_all(&stage)
            .await
            .map_err(|_| "storage_unavailable")?;
        check_space(
            fs4::available_space(&stage).map_err(|_| "storage_unavailable")?,
            job.snapshot().total,
        )?;
        for (name, size, _) in files(&paths.model) {
            let mut out = fs::File::create_new(stage.join(name))
                .await
                .map_err(|_| "write_failed")?;
            if local {
                let src = inbox.join(name);
                let meta = src.symlink_metadata().map_err(|_| "file_missing")?;
                if !meta.is_file() || meta.len() != size {
                    return Err("size_mismatch");
                }
                let mut file = fs::File::open(src)
                    .await
                    .map_err(|_| "read_failed")?
                    .take(size);
                let mut buf = vec![0; 1024 * 1024];
                loop {
                    let n = file.read(&mut buf).await.map_err(|_| "read_failed")?;
                    if n == 0 {
                        break;
                    }
                    out.write_all(&buf[..n]).await.map_err(|_| "write_failed")?;
                    job.progress(n as u64)?;
                }
            } else {
                job.phase("downloading")?;
                download(
                    paths.mirror.as_deref().ok_or("mirror_missing")?,
                    name,
                    size,
                    job,
                    &mut out,
                )
                .await?;
            }
            out.sync_all().await.map_err(|_| "write_failed")?;
        }
        job.phase("verifying")?;
        verify(&stage, &paths.model).await?;
        self.smoke(job, &stage).await?;
        job.phase("publishing")?;
        fs::write(stage.join("verified"), &paths.model.space_id)
            .await
            .map_err(|_| "write_failed")?;
        fs::create_dir_all(paths.root.join("artifacts"))
            .await
            .map_err(|_| "write_failed")?;
        // Only a corrupt/incomplete installation reaches this branch.
        if dest.exists() {
            fs::remove_dir_all(&dest).await.map_err(|_| "model_busy")?;
        }
        fs::rename(stage, dest).await.map_err(|_| "publish_failed")
    }

    async fn smoke(&self, job: &Job, dir: &Path) -> Result<()> {
        job.phase("testing")?;
        timeout(LOAD, async {
            let mut worker = Worker::open(&self.paths.exe, dir, 8, false).await?;
            let result = worker.smoke().await;
            worker.close().await;
            result
        })
        .await
        .map_err(|_| "load_timeout")??;
        job.progress(0)
    }

    pub async fn uninstall(&self) -> Result<()> {
        let _lease = self.paths.lease()?;
        for path in &self.libraries {
            if !path.is_file() {
                return Err("binding_check_failed");
            }
            let db = turso::Builder::new_local(path.to_str().ok_or("binding_check_failed")?)
                .experimental_multiprocess_wal(cfg!(unix))
                .build()
                .await
                .map_err(|_| "binding_check_failed")?;
            let conn = db.connect().map_err(|_| "binding_check_failed")?;
            // Harrier is the only managed artifact. Even paused/rollback bindings
            // must be detached before removing it.
            let mut rows = conn
                .query("SELECT 1 FROM semantic_binding_v2 LIMIT 1", ())
                .await
                .map_err(|_| "binding_check_failed")?;
            if rows
                .next()
                .await
                .map_err(|_| "binding_check_failed")?
                .is_some()
            {
                return Err("model_referenced");
            }
        }
        let dir = self.paths.artifact();
        if dir.exists() {
            fs::remove_dir_all(dir).await.map_err(|_| "remove_failed")?;
        }
        let stage = self
            .paths
            .root
            .join("staging")
            .join(&self.paths.model.weights_sha256);
        if stage.exists() {
            let _ = fs::remove_dir_all(stage).await;
        }
        *self.job.lock().unwrap() = None;
        Ok(())
    }
}

async fn download(base: &str, name: &str, size: u64, job: &Job, out: &mut fs::File) -> Result<()> {
    let base = base.trim();
    if !base.starts_with("https://") {
        return Err("invalid_mirror");
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(5))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "invalid_mirror")?;
    let url = format!("{}/{name}", base.trim_end_matches('/'));
    transfer(&client, &url, size, job, out).await
}

async fn transfer(
    client: &reqwest::Client,
    url: &str,
    size: u64,
    job: &Job,
    out: &mut fs::File,
) -> Result<()> {
    let mut received = 0;
    let mut tag = None;
    for _ in 0..5 {
        job.progress(0)?;
        let mut request = client.get(url).header("Accept-Encoding", "identity");
        if received > 0 {
            let etag = tag.as_ref().ok_or("download_interrupted")?;
            request = request
                .header("Range", format!("bytes={received}-"))
                .header("If-Range", etag);
        }
        let mut response = request.send().await.map_err(|_| "download_failed")?;
        let new_tag = response
            .headers()
            .get("etag")
            .filter(|t| !t.as_bytes().starts_with(b"W/"))
            .cloned();
        if received == 0 {
            if response.status() != 200 {
                return Err("download_failed");
            }
            if response.content_length().is_some_and(|n| n != size) {
                return Err("size_mismatch");
            }
            tag = new_tag;
        } else if response.status() != 206
            || tag != new_tag
            || response
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok())
                != Some(&format!("bytes {received}-{}/{size}", size - 1))
        {
            return Err("download_changed");
        }
        while let Ok(Some(bytes)) = response.chunk().await {
            received += bytes.len() as u64;
            if received > size {
                return Err("size_mismatch");
            }
            out.write_all(&bytes).await.map_err(|_| "write_failed")?;
            job.progress(bytes.len() as u64)?;
        }
        if received == size {
            return Ok(());
        }
    }
    Err("download_interrupted")
}

fn check_space(available: u64, total: u64) -> Result<()> {
    if available < total.saturating_add(8 * 1024 * 1024) {
        return Err("disk_full");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn space_check_reserves_room_for_metadata() {
        assert_eq!(check_space(650_877_497, 650_877_497), Err("disk_full"));
        assert!(check_space(700_000_000, 650_877_497).is_ok());
    }

    #[tokio::test]
    async fn interrupted_transfer_resumes_only_the_same_representation() {
        for tag in ["v1", "v2"] {
            let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/model", socket.local_addr().unwrap());
            let server = tokio::spawn(async move {
                for i in 0..2 {
                    let (mut stream, _) = socket.accept().await.unwrap();
                    let mut data = Vec::new();
                    while !data.ends_with(b"\r\n\r\n") {
                        data.push(stream.read_u8().await.unwrap());
                    }
                    let request = String::from_utf8(data).unwrap().to_ascii_lowercase();
                    if i == 0 {
                        stream.write_all(b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabc").await.unwrap();
                    } else {
                        assert!(request.contains("range: bytes=3-"));
                        assert!(request.contains("if-range: \"v1\""));
                        let response = format!(
                            "HTTP/1.1 206 Partial Content\r\nETag: \"{tag}\"\r\nContent-Range: bytes 3-5/6\r\nContent-Length: 3\r\n\r\ndef"
                        );
                        stream.write_all(response.as_bytes()).await.unwrap();
                    }
                }
            });
            let job = Job(Mutex::new(InstallJob {
                job_id: "test".into(),
                phase: "downloading".into(),
                bytes: 0,
                total: 6,
                error: None,
            }));
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("model");
            let mut out = fs::File::create_new(&path).await.unwrap();
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let result = timeout(
                Duration::from_secs(10),
                transfer(&client, &url, 6, &job, &mut out),
            )
            .await
            .unwrap();
            server.await.unwrap();
            out.flush().await.unwrap();
            if tag == "v1" {
                result.unwrap();
                assert_eq!(fs::read(path).await.unwrap(), b"abcdef");
            } else {
                assert_eq!(result, Err("download_changed"));
                assert_eq!(fs::read(path).await.unwrap(), b"abc");
            }
        }
    }

    #[tokio::test]
    async fn redirected_transfer_preserves_range_resume() {
        let cdn = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_addr = cdn.local_addr().unwrap();
        let hub = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/resolve/model", hub.local_addr().unwrap());
        let hub_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut stream, _) = hub.accept().await.unwrap();
                let mut data = Vec::new();
                while !data.ends_with(b"\r\n\r\n") {
                    data.push(stream.read_u8().await.unwrap());
                }
                let response = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/blob\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let cdn_task = tokio::spawn(async move {
            for i in 0..2 {
                let (mut stream, _) = cdn.accept().await.unwrap();
                let mut data = Vec::new();
                while !data.ends_with(b"\r\n\r\n") {
                    data.push(stream.read_u8().await.unwrap());
                }
                let request = String::from_utf8(data).unwrap().to_ascii_lowercase();
                if i == 0 {
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabc",
                        )
                        .await
                        .unwrap();
                } else {
                    assert!(request.contains("range: bytes=3-"));
                    assert!(request.contains("if-range: \"v1\""));
                    stream
                        .write_all(
                            b"HTTP/1.1 206 Partial Content\r\nETag: \"v1\"\r\nContent-Range: bytes 3-5/6\r\nContent-Length: 3\r\nConnection: close\r\n\r\ndef",
                        )
                        .await
                        .unwrap();
                }
            }
        });
        let job = Job(Mutex::new(InstallJob {
            job_id: "redirect-test".into(),
            phase: "downloading".into(),
            bytes: 0,
            total: 6,
            error: None,
        }));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model");
        let mut out = fs::File::create_new(&path).await.unwrap();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .unwrap();
        timeout(
            Duration::from_secs(10),
            transfer(&client, &url, 6, &job, &mut out),
        )
        .await
        .unwrap()
        .unwrap();
        hub_task.await.unwrap();
        cdn_task.await.unwrap();
        out.flush().await.unwrap();
        assert_eq!(fs::read(path).await.unwrap(), b"abcdef");
    }

    #[tokio::test]
    async fn download_rejects_non_https_mirror() {
        let job = Job(Mutex::new(InstallJob {
            job_id: "http-reject".into(),
            phase: "downloading".into(),
            bytes: 0,
            total: 6,
            error: None,
        }));
        let dir = tempfile::tempdir().unwrap();
        let mut out = fs::File::create_new(dir.path().join("model"))
            .await
            .unwrap();
        assert_eq!(
            download("http://example.com/repo", "model", 6, &job, &mut out).await,
            Err("invalid_mirror")
        );
    }

    #[tokio::test]
    async fn same_size_corruption_fails_verification() {
        let dir = tempfile::tempdir().unwrap();
        let file = fs::File::create(dir.path().join(TOKENIZER)).await.unwrap();
        file.set_len(TOKEN_BYTES).await.unwrap();
        assert_eq!(
            verify(dir.path(), &crate::catalog::harrier()).await,
            Err("digest_mismatch")
        );
    }
}
