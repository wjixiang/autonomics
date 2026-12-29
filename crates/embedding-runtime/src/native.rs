//! Lazy, GPU-preferred managed Harrier runtime. Only trusted host code selects paths.
use crate::{
    EmbeddingPreset, EmbeddingProfile, ManagedDriver, ProfileSettings, catalog::harrier,
    install::Job, worker::Worker,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use text_embedding::{
    EmbeddingGrant, EmbeddingInput, EmbeddingOutput, Purpose, ResolveError, TextEmbedder,
    provider::error::{Error, Result as EmbedResult},
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, timeout},
};
use utoipa::ToSchema;

pub(super) type Result<T> = std::result::Result<T, &'static str>;
pub(super) const WEIGHTS: &str = "harrier-q8_0.gguf";
pub(super) const TOKENIZER: &str = "tokenizer.json";
pub(super) const TOKEN_BYTES: u64 = 11_423_705;
pub(super) const LOAD: Duration = Duration::from_secs(120);
const GPU_WORKER_MISSING: &str = "gpu_worker_missing";

/// Host execution policy, independent of model identity and library grants.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DevicePreference {
    #[default]
    Auto,
    Cpu,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceSettings {
    pub device_preference: DevicePreference,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct RuntimeStatus {
    #[serde(default)]
    pub device_preference: DevicePreference,
    #[serde(default)]
    pub gpu_worker_available: bool,
    pub active_device: Option<String>,
    pub gpu_fallback: Option<String>,
    pub installed: bool,
    pub install_allowed: bool,
    pub platform: String,
    pub worker_available: bool,
    pub pid: Option<u32>,
    pub batches: u64,
    pub failures: u64,
    pub last_error: Option<String>,
    pub job: Option<crate::install::InstallJob>,
    pub download_configured: bool,
}

pub(super) struct Paths {
    pub root: PathBuf,
    pub exe: PathBuf,
    pub mirror: Option<String>,
    pub model: EmbeddingPreset,
}

impl Paths {
    fn gpu_exe(&self) -> PathBuf {
        self.exe.with_file_name(format!(
            "autonomics-embed-worker-gpu{}",
            std::env::consts::EXE_SUFFIX
        ))
    }
    fn save_device(&self, preference: DevicePreference) -> Result<()> {
        let tmp = self
            .root
            .join(format!("device-{}.tmp", uuid::Uuid::new_v4()));
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&self.root)?;
            std::fs::write(&tmp, serde_json::to_vec(&preference)?)?;
            std::fs::rename(&tmp, self.root.join("device.json"))
        };
        write().map_err(|_| {
            let _ = std::fs::remove_file(tmp);
            "storage_unavailable"
        })
    }

    pub fn artifact(&self) -> PathBuf {
        self.root.join("artifacts").join(&self.model.weights_sha256)
    }
    pub fn available(&self) -> bool {
        #[cfg(target_arch = "x86_64")]
        if !(std::is_x86_feature_detected!("avx2")
            && std::is_x86_feature_detected!("bmi2")
            && std::is_x86_feature_detected!("fma")
            && std::is_x86_feature_detected!("f16c")
            && std::is_x86_feature_detected!("sse4.2"))
        {
            return false;
        }
        self.exe.is_absolute() && self.exe.is_file()
    }
    pub fn installed(&self) -> bool {
        let dir = self.artifact();
        dir.join("verified").is_file()
            && [(WEIGHTS, self.model.model_bytes), (TOKENIZER, TOKEN_BYTES)]
                .iter()
                .all(|(name, size)| {
                    dir.join(name)
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_file() && m.len() == *size)
                })
    }
    pub fn lease(&self) -> Result<File> {
        std::fs::create_dir_all(&self.root).map_err(|_| "storage_unavailable")?;
        let f = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.root.join("harrier.lock"))
            .map_err(|_| "storage_unavailable")?;
        f.try_lock().map_err(|_| "model_busy")?;
        Ok(f)
    }
}

pub struct NativeRuntime {
    pub(super) rollout_open: bool,
    pub(super) paths: Arc<Paths>,
    pub(super) libraries: Vec<PathBuf>,
    pub(super) job: Mutex<Option<Arc<Job>>>,
    stats: Arc<Mutex<RuntimeStatus>>,
    queues: OnceLock<Queues>,
    tokenizer: tokio::sync::OnceCell<Arc<tokenizers::Tokenizer>>,
}

fn installations_open(build: Option<&str>, stopped: bool) -> bool {
    let supported = matches!(
        (std::env::consts::OS, std::env::consts::ARCH),
        ("linux" | "windows", "x86_64") | ("macos", "aarch64")
    );
    supported && !stopped && matches!(build, None | Some("open"))
}

fn resolve_mirror(
    explicit_mirror: Option<&str>,
    hf_offline: Option<&str>,
    hf_endpoint: Option<&str>,
) -> Option<String> {
    if let Some(mirror) = explicit_mirror.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(mirror.to_string());
    }
    let offline = hf_offline
        .map(str::trim)
        .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    if offline {
        return None;
    }
    Some(crate::catalog::default_hf_mirror(hf_endpoint))
}

#[test]
fn rollout_fails_closed() {
    assert!(!installations_open(Some("closed"), false));
    assert!(!installations_open(Some("invalid"), false));
    assert!(!installations_open(Some("open"), true));
    assert!(!installations_open(None, true));
    let mut runtime = NativeRuntime::new(PathBuf::new(), PathBuf::new(), None);
    runtime.rollout_open = false;
    assert_eq!(
        Arc::new(runtime).install().unwrap_err(),
        "installation_paused"
    );
}

#[test]
fn mirror_defaults_to_pinned_huggingface_repo_and_honors_overrides() {
    let default_url = format!(
        "https://huggingface.co/{}/resolve/{}",
        crate::catalog::HARRIER_HF_REPO,
        crate::catalog::HARRIER_HF_REVISION
    );
    assert_eq!(
        resolve_mirror(None, None, None).as_deref(),
        Some(default_url.as_str())
    );
    assert_eq!(
        resolve_mirror(Some("  "), None, None).as_deref(),
        Some(default_url.as_str())
    );
    assert_eq!(
        resolve_mirror(None, None, Some("https://hf-mirror.com/")).as_deref(),
        Some(
            format!(
                "https://hf-mirror.com/{}/resolve/{}",
                crate::catalog::HARRIER_HF_REPO,
                crate::catalog::HARRIER_HF_REVISION
            )
            .as_str()
        )
    );
    assert_eq!(
        resolve_mirror(Some("https://mirror.internal/harrier"), Some("1"), None).as_deref(),
        Some("https://mirror.internal/harrier")
    );
    assert_eq!(resolve_mirror(None, Some("1"), None), None);
    assert_eq!(resolve_mirror(None, Some("true"), None), None);
}

impl NativeRuntime {
    pub fn bundled(state: &Path) -> Self {
        let exe = std::env::current_exe()
            .map(|p| {
                p.with_file_name(format!(
                    "autonomics-embed-worker{}",
                    std::env::consts::EXE_SUFFIX
                ))
            })
            .unwrap_or_default();
        let mirror = resolve_mirror(
            std::env::var("AUTONOMICS_EMBEDDING_MIRROR").ok().as_deref(),
            std::env::var("HF_HUB_OFFLINE").ok().as_deref(),
            std::env::var("HF_ENDPOINT").ok().as_deref(),
        );
        let mut runtime = Self::new(state.join("embeddings"), exe, mirror);
        runtime.rollout_open = installations_open(
            option_env!("AUTONOMICS_HARRIER_ROLLOUT"),
            std::env::var_os("AUTONOMICS_HARRIER_STOP_INSTALLS").is_some(),
        );
        runtime
    }
    pub fn new(root: PathBuf, exe: PathBuf, mirror: Option<String>) -> Self {
        let device_preference = std::fs::read(root.join("device.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            rollout_open: true,
            paths: Arc::new(Paths {
                root,
                exe,
                mirror,
                model: harrier(),
            }),
            libraries: vec![],
            job: Mutex::default(),
            stats: Arc::new(Mutex::new(RuntimeStatus {
                device_preference,
                ..Default::default()
            })),
            queues: OnceLock::new(),
            tokenizer: Default::default(),
        }
    }
    /// Register the state databases owning bindings, never paths from an API request.
    pub fn with_libraries(mut self, libraries: Vec<PathBuf>) -> Self {
        self.libraries = libraries;
        self
    }

    pub fn status(&self) -> RuntimeStatus {
        let mut status = self.stats.lock().unwrap().clone();
        status.installed = self.paths.installed();
        status.worker_available = self.paths.available();
        status.gpu_worker_available = status.worker_available && self.paths.gpu_exe().is_file();
        status.install_allowed = status.worker_available && self.rollout_open;
        status.platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
        status.download_configured = self.paths.mirror.is_some();
        status.job = self.job.lock().unwrap().as_ref().map(|j| j.snapshot());
        status
    }
    fn queues(&self) -> &Queues {
        self.queues.get_or_init(|| {
            let (query, q) = mpsc::channel(16);
            let (index, i) = mpsc::channel(8);
            tokio::spawn(serve(self.paths.clone(), self.stats.clone(), q, i));
            Queues { query, index }
        })
    }
    pub async fn set_device(&self, preference: DevicePreference) -> Result<()> {
        let (done, rx) = oneshot::channel();
        self.queues()
            .query
            .try_send(Message::Device(preference, done))
            .map_err(|_| "queue_busy")?;
        timeout(LOAD, rx)
            .await
            .map_err(|_| "worker_timeout")?
            .map_err(|_| "worker_closed")?
    }

    pub async fn unload(&self) -> Result<()> {
        if let Some(queues) = self.queues.get() {
            let (done, rx) = oneshot::channel();
            queues
                .query
                .try_send(Message::Stop(done))
                .map_err(|_| "queue_busy")?;
            timeout(LOAD, rx)
                .await
                .map_err(|_| "worker_timeout")?
                .map_err(|_| "worker_closed")?;
        }
        Ok(())
    }
    pub async fn probe(&self, profile: &EmbeddingProfile) -> Result<u64> {
        if !self.paths.available() {
            return Err("worker_unavailable");
        }
        if !self.paths.installed() {
            return Err("model_missing");
        }
        if profile.space_id != self.paths.model.space_id
            || !(1..=4).contains(&profile.settings.batch_size)
        {
            return Err("version_mismatch");
        }
        let start = Instant::now();
        self.provider(profile, Purpose::Query)
            .embed(&EmbeddingInput::new("probe", "单细胞 RNA-seq"))
            .await
            .map_err(|_| "probe_failed")?;
        Ok(start.elapsed().as_millis() as u64)
    }
    fn provider(&self, profile: &EmbeddingProfile, purpose: Purpose) -> Provider {
        let queues = self.queues();
        let tx = match purpose {
            Purpose::Query => &queues.query,
            Purpose::Index => &queues.index,
        };
        Provider {
            tokenizer: self.tokenizer.get().cloned(),
            profile: profile.clone(),
            tx: tx.clone(),
            purpose,
        }
    }
}

#[async_trait]
impl ManagedDriver for NativeRuntime {
    fn installed(&self, preset: &EmbeddingPreset) -> bool {
        preset.space_id == self.paths.model.space_id && self.paths.installed()
    }
    async fn connect(
        &self,
        profile: &EmbeddingProfile,
        _: &EmbeddingGrant,
        purpose: Purpose,
    ) -> std::result::Result<Arc<dyn TextEmbedder>, ResolveError> {
        if profile.space_id != self.paths.model.space_id {
            return Err(ResolveError::IdentityMismatch);
        }
        if !self.paths.available() {
            return Err(ResolveError::Unavailable);
        }
        if purpose == Purpose::Index {
            self.tokenizer
                .get_or_try_init(|| async {
                    let dir = self.paths.artifact();
                    let digest = self.paths.model.tokenizer_sha256.clone();
                    tokio::task::spawn_blocking(move || {
                        use sha2::{Digest, Sha256};
                        let bytes = std::fs::read(dir.join(TOKENIZER))
                            .map_err(|_| ResolveError::ModelMissing)?;
                        if format!("{:x}", Sha256::digest(&bytes)) != digest {
                            return Err(ResolveError::IdentityMismatch);
                        }
                        tokenizers::Tokenizer::from_bytes(bytes)
                            .map(Arc::new)
                            .map_err(|_| ResolveError::IdentityMismatch)
                    })
                    .await
                    .map_err(|_| ResolveError::Unavailable)?
                })
                .await?;
        }
        Ok(Arc::new(self.provider(profile, purpose)))
    }
}

struct Queues {
    query: mpsc::Sender<Message>,
    index: mpsc::Sender<Message>,
}
enum Message {
    Device(DevicePreference, oneshot::Sender<Result<()>>),
    Stop(oneshot::Sender<()>),
    Batch {
        settings: ProfileSettings,
        texts: Vec<String>,
        purpose: Purpose,
        reply: oneshot::Sender<Result<Vec<Vec<f32>>>>,
    },
}
struct Provider {
    tokenizer: Option<Arc<tokenizers::Tokenizer>>,
    profile: EmbeddingProfile,
    tx: mpsc::Sender<Message>,
    purpose: Purpose,
}

#[async_trait]
impl TextEmbedder for Provider {
    fn input_tokens(&self, text: &str) -> EmbedResult<usize> {
        self.tokenizer
            .as_ref()
            .ok_or_else(|| Error::Provider("index tokenizer unavailable".into()))?
            .encode(text, true)
            .map(|e| e.len())
            .map_err(|_| Error::Provider("tokenizer failed".into()))
    }
    fn signature(&self) -> String {
        self.profile.space_id.clone()
    }
    async fn embed(&self, input: &EmbeddingInput) -> EmbedResult<EmbeddingOutput> {
        self.batch_embed(std::slice::from_ref(input))
            .await?
            .remove(&input.id)
            .ok_or_else(|| Error::MissingVector {
                id: input.id.clone(),
            })
    }
    async fn batch_embed(
        &self,
        inputs: &[EmbeddingInput],
    ) -> EmbedResult<BTreeMap<String, EmbeddingOutput>> {
        let mut out = BTreeMap::new();
        for chunk in inputs.chunks(self.profile.settings.batch_size as usize) {
            if chunk.iter().any(|i| i.text.len() > 65536) {
                return Err(Error::Provider("input_too_long".into()));
            }
            let (reply, rx) = oneshot::channel();
            self.tx
                .try_send(Message::Batch {
                    settings: self.profile.settings.clone(),
                    texts: chunk.iter().map(|i| i.text.clone()).collect(),
                    purpose: self.purpose,
                    reply,
                })
                .map_err(|_| Error::Provider("queue_busy".into()))?;
            let vectors = timeout(LOAD + Duration::from_secs(60), rx)
                .await
                .map_err(|_| Error::Provider("queue_timeout".into()))?
                .map_err(|_| Error::Provider("worker_closed".into()))?
                .map_err(|e| Error::Provider(e.into()))?;
            for (input, v) in chunk.iter().zip(vectors) {
                out.insert(input.id.clone(), EmbeddingOutput::new(self.signature(), v));
            }
        }
        Ok(out)
    }
}

struct Session {
    worker: Worker,
    _lease: File,
}
impl Session {
    async fn open(paths: &Paths, threads: u32, gpu: bool) -> Result<Self> {
        let lease = paths.lease()?;
        if !paths.installed() {
            return Err("model_missing");
        }
        let dir = paths.artifact();
        crate::install::verify(&dir, &paths.model).await?;
        let exe = if gpu {
            paths.gpu_exe()
        } else {
            paths.exe.clone()
        };
        let worker = Worker::open(&exe, &dir, threads, gpu).await?;
        Ok(Self {
            worker,
            _lease: lease,
        })
    }
    async fn infer(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let ids = texts
            .iter()
            .map(|t| self.worker.encode(t))
            .collect::<Result<Vec<_>>>()?;
        let mut out = vec![];
        let mut start = 0;
        while start < ids.len() {
            let mut total = 0;
            let mut end = start;
            while end < ids.len() && total + ids[end].len() <= 1024 {
                total += ids[end].len();
                end += 1;
            }
            out.extend(self.worker.run(&ids[start..end]).await?);
            start = end;
        }
        Ok(out)
    }
}

async fn close(session: &mut Option<Session>, stats: &Mutex<RuntimeStatus>) {
    if let Some(s) = session.take() {
        s.worker.close().await;
    }
    let mut st = stats.lock().unwrap();
    st.pid = None;
    st.active_device = None;
}

async fn serve(
    paths: Arc<Paths>,
    stats: Arc<Mutex<RuntimeStatus>>,
    mut query: mpsc::Receiver<Message>,
    mut index: mpsc::Receiver<Message>,
) {
    let mut session: Option<Session> = None;
    let mut idle = Duration::from_secs(300);
    let mut burst = 0u32;
    let mut failures = 0;
    let mut retry = Instant::now();
    loop {
        let next = async {
            if burst >= 8
                && let Ok(m) = index.try_recv()
            {
                return Some(m);
            }
            tokio::select! {biased;
                Some(m)=query.recv()=>Some(m),
                Some(m)=index.recv()=>Some(m),
                else=>None
            }
        };
        let msg = match timeout(idle, next).await {
            Err(_) => {
                close(&mut session, &stats).await;
                continue;
            }
            Ok(None) => break,
            Ok(Some(m)) => m,
        };
        let (settings, texts, purpose, reply) = match msg {
            Message::Device(preference, done) => {
                // Serialize changes with batches so in-flight requests can finish.
                let saved = paths.save_device(preference);
                if saved.is_ok() {
                    close(&mut session, &stats).await;
                    let mut st = stats.lock().unwrap();
                    st.device_preference = preference;
                    st.gpu_fallback = None;
                    failures = 0;
                    retry = Instant::now();
                }
                let _ = done.send(saved);
                continue;
            }
            Message::Stop(done) => {
                close(&mut session, &stats).await;
                let _ = done.send(());
                continue;
            }
            Message::Batch {
                settings,
                texts,
                purpose,
                reply,
            } => (settings, texts, purpose, reply),
        };
        if reply.is_closed() {
            continue;
        }
        if Instant::now() < retry {
            let _ = reply.send(Err("worker_backoff"));
            continue;
        }
        burst = if purpose == Purpose::Index {
            0
        } else {
            burst.saturating_add(1)
        };
        idle = Duration::from_secs(settings.idle_timeout_secs.into());
        // A CPU session may stay busy for hours during indexing. Pick up a
        // newly installed companion between batches, but don't keep retrying
        // a GPU that actually failed to load or run.
        let (auto, missing) = {
            let st = stats.lock().unwrap();
            (
                st.device_preference == DevicePreference::Auto,
                st.gpu_fallback.as_deref() == Some(GPU_WORKER_MISSING),
            )
        };
        if session.as_ref().is_some_and(|s| {
            !s.worker.gpu
                && (s.worker.threads != settings.cpu_threads
                    || (auto && missing && paths.gpu_exe().is_file()))
        }) {
            close(&mut session, &stats).await;
        }
        let mut gpu = session
            .as_ref()
            .map_or_else(|| auto && paths.gpu_exe().is_file(), |s| s.worker.gpu);
        if session.is_none() && auto && !gpu {
            stats.lock().unwrap().gpu_fallback = Some(GPU_WORKER_MISSING.into());
        }
        let result = loop {
            let attempt = async {
                if session.is_none() {
                    let deadline = if gpu { Duration::from_secs(45) } else { LOAD };
                    let s = timeout(deadline, Session::open(&paths, settings.cpu_threads, gpu))
                        .await
                        .map_err(|_| "load_timeout")??;
                    let mut st = stats.lock().unwrap();
                    st.pid = s.worker.pid();
                    st.active_device = Some(if gpu { "gpu" } else { "cpu" }.into());
                    if gpu {
                        st.gpu_fallback = None;
                    }
                    session = Some(s);
                }
                if reply.is_closed() {
                    return Err("cancelled");
                }
                let budget = if purpose == Purpose::Query { 15 } else { 60 };
                timeout(
                    Duration::from_secs(budget),
                    session.as_mut().unwrap().infer(&texts),
                )
                .await
                .map_err(|_| "inference_timeout")?
            }
            .await;
            match attempt {
                Err(
                    "empty_input" | "input_too_long" | "missing_eot" | "cancelled" | "model_busy"
                    | "model_missing",
                ) => break attempt,
                Err(e) if gpu && !reply.is_closed() => {
                    close(&mut session, &stats).await;
                    stats.lock().unwrap().gpu_fallback = Some(e.into());
                    gpu = false;
                }
                _ => break attempt,
            }
        };
        match &result {
            Ok(_) => {
                failures = 0;
                let mut st = stats.lock().unwrap();
                st.batches += 1;
                st.last_error = None;
            }
            Err("empty_input" | "input_too_long" | "cancelled") => {}
            Err(e) => {
                close(&mut session, &stats).await;
                failures += 1;
                if failures >= 3 {
                    retry = Instant::now() + Duration::from_secs(30);
                    failures = 0;
                }
                let mut st = stats.lock().unwrap();
                st.failures += 1;
                st.last_error = Some(e.to_string());
            }
        }
        let _ = reply.send(result);
    }
    close(&mut session, &stats).await;
}
