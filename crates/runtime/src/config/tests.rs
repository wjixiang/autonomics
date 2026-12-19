use std::path::PathBuf;

use bib_base::BibHttpOptions;

use super::defaults::*;
use super::*;

static BIB_HTTP_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static DATA_DIR_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn env_data_dir_override() {
    let _guard = DATA_DIR_ENV_LOCK.lock().unwrap();
    // SAFETY: guarded by DATA_DIR_ENV_LOCK for tests that assert defaults.
    unsafe {
        std::env::set_var(ENV_DATA_DIR, "/tmp/env-data");
    }
    let cfg = RuntimeConfig::default();
    assert_eq!(cfg.data_dir, PathBuf::from("/tmp/env-data"));
    unsafe {
        std::env::remove_var(ENV_DATA_DIR);
    }
}

#[test]
fn builder_takes_precedence_over_env() {
    let _guard = DATA_DIR_ENV_LOCK.lock().unwrap();
    // SAFETY: guarded by DATA_DIR_ENV_LOCK for tests that assert defaults.
    unsafe {
        std::env::set_var(ENV_DATA_DIR, "/tmp/env-data");
    }
    let cfg = RuntimeConfig::builder()
        .data_dir("/tmp/explicit-data")
        .build();
    assert_eq!(cfg.data_dir, PathBuf::from("/tmp/explicit-data"));
    unsafe {
        std::env::remove_var(ENV_DATA_DIR);
    }
}

#[test]
fn bib_http_defaults_to_all_none() {
    let _guard = BIB_HTTP_ENV_LOCK.lock().unwrap();
    let cfg = RuntimeConfig::default();
    assert!(cfg.bib_http.user_agent.is_none());
    assert!(cfg.bib_http.connect_timeout.is_none());
    assert!(cfg.bib_http.request_timeout.is_none());
    assert!(cfg.bib_http.proxy_url.is_none());
    assert!(cfg.bib_http.accept_invalid_certs.is_none());
}

#[test]
fn bib_http_builder_overrides() {
    let opts = BibHttpOptions {
        user_agent: Some("autonomics-test/0.1".into()),
        connect_timeout: Some(std::time::Duration::from_secs(3)),
        request_timeout: Some(std::time::Duration::from_secs(20)),
        proxy_url: Some("http://proxy.test:3128".into()),
        accept_invalid_certs: Some(false),
    };
    let cfg = RuntimeConfig::builder().bib_http(opts.clone()).build();
    assert_eq!(cfg.bib_http, opts);
}

#[test]
fn bib_http_env_user_agent_override() {
    let _guard = BIB_HTTP_ENV_LOCK.lock().unwrap();
    unsafe {
        std::env::set_var(ENV_HTTP_USER_AGENT, "from-env");
    }
    let cfg = RuntimeConfig::default();
    assert_eq!(cfg.bib_http.user_agent.as_deref(), Some("from-env"));
    unsafe {
        std::env::remove_var(ENV_HTTP_USER_AGENT);
    }
}
