use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_lsp::lsp_types as lsp;

use crate::documents::Document;
use crate::{
    Capabilities, Diagnostic, DiagnosticVersion, DiagnosticsResult, RelatedDiagnostic, Severity,
    query::bounded,
};
use local_fs::workspace::WorkspaceFiles;

const REPORT_LIMIT: usize = 2000;
const PULL_CACHE_AGE: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(crate) struct Report {
    version: DiagnosticVersion,
    items: Arc<[lsp::Diagnostic]>,
    truncated: bool,
}

impl Report {
    fn new(version: DiagnosticVersion, mut items: Vec<lsp::Diagnostic>) -> Self {
        let truncated = items.len() > REPORT_LIMIT;
        items.truncate(REPORT_LIMIT);
        Self {
            version,
            items: items.into(),
            truncated,
        }
    }
}

struct Entry {
    revision: String,
    version: Option<i32>,
    report: Option<Report>,
    pulled_at: Option<(u64, Instant)>,
}

#[derive(Default)]
pub(crate) struct DiagnosticCache(Mutex<Cache>);

#[derive(Default)]
struct Cache {
    documents: HashMap<lsp::Url, Entry>,
    refresh: u64,
}

impl DiagnosticCache {
    pub fn track(&self, document: &Document, version: Option<i32>) {
        let mut cache = self.0.lock().unwrap();
        let entry = cache.documents.get(&document.path.uri);
        if entry.is_none_or(|entry| entry.version != version || entry.revision != document.revision)
        {
            cache.documents.insert(
                document.path.uri.clone(),
                Entry {
                    revision: document.revision.clone(),
                    version,
                    report: None,
                    pulled_at: None,
                },
            );
        }
    }

    pub fn forget(&self, uri: &lsp::Url) {
        self.0.lock().unwrap().documents.remove(uri);
    }

    pub fn refresh(&self) {
        self.0.lock().unwrap().refresh += 1;
    }

    pub fn publish(&self, params: lsp::PublishDiagnosticsParams) {
        let mut cache = self.0.lock().unwrap();
        let Some(entry) = cache.documents.get_mut(&params.uri) else {
            return;
        };
        let version = match params.version {
            Some(number) if entry.version == Some(number) => DiagnosticVersion::Versioned,
            Some(_) => return,
            None if entry
                .report
                .as_ref()
                .is_some_and(|report| report.version == DiagnosticVersion::Versioned) =>
            {
                return;
            }
            None => DiagnosticVersion::Unversioned,
        };
        entry.report = Some(Report::new(version, params.diagnostics));
    }

    pub fn get(&self, document: &Document, pull: bool) -> Option<Report> {
        let cache = self.0.lock().unwrap();
        let entry = cache.documents.get(&document.path.uri)?;
        if entry.revision != document.revision
            || (pull
                && !entry.pulled_at.is_some_and(|(generation, at)| {
                    generation == cache.refresh && at.elapsed() < PULL_CACHE_AGE
                }))
        {
            return None;
        }
        entry.report.clone()
    }

    pub fn stamp(&self, document: &Document) -> Option<(u64, Option<i32>)> {
        let cache = self.0.lock().unwrap();
        let entry = cache.documents.get(&document.path.uri)?;
        (entry.revision == document.revision).then_some((cache.refresh, entry.version))
    }

    pub fn store_pull(
        &self,
        document: &Document,
        stamp: (u64, Option<i32>),
        items: Vec<lsp::Diagnostic>,
    ) -> Option<Report> {
        let mut cache = self.0.lock().unwrap();
        let (generation, version) = stamp;
        if cache.refresh != generation {
            return None;
        }
        let entry = cache.documents.get_mut(&document.path.uri)?;
        if entry.revision != document.revision || entry.version != version {
            return None;
        }
        let report = Report::new(DiagnosticVersion::Versioned, items);
        entry.report = Some(report.clone());
        entry.pulled_at = Some((generation, Instant::now()));
        Some(report)
    }
}

pub(crate) async fn result(
    files: &WorkspaceFiles,
    document: &Document,
    capabilities: Capabilities,
    report: Option<Report>,
    overlays: &[Document],
) -> DiagnosticsResult {
    let mut result = DiagnosticsResult {
        state: "pending",
        source: "saved",
        revision: document.revision.clone(),
        version: DiagnosticVersion::Pending,
        items: Vec::new(),
        truncated: false,
        outside_workspace: false,
        retry_after_ms: Some(500),
        capabilities,
    };
    let Some(report) = report else {
        return result;
    };
    result.state = "ready";
    result.version = report.version;
    result.truncated = report.truncated;
    result.retry_after_ms = None;

    for item in report.items.iter() {
        let Some(range) = document.range(item.range) else {
            continue;
        };
        let mut related = Vec::new();
        for entry in item.related_information.iter().flatten().take(8) {
            let location = &entry.location;
            match crate::documents::read_target(files, &location.uri, document, overlays).await {
                Ok(target) => {
                    if let Some(location) = target.definition(files, location.range) {
                        related.push(RelatedDiagnostic {
                            location,
                            message: bounded(entry.message.clone(), 512),
                        });
                    }
                }
                Err(crate::LspError::InvalidPath) => result.outside_workspace = true,
                Err(_) => {}
            }
        }
        result.items.push(Diagnostic {
            range,
            severity: match item.severity {
                Some(lsp::DiagnosticSeverity::ERROR) => Severity::Error,
                Some(lsp::DiagnosticSeverity::INFORMATION) => Severity::Information,
                Some(lsp::DiagnosticSeverity::HINT) => Severity::Hint,
                _ => Severity::Warning,
            },
            message: bounded(item.message.clone(), 2048),
            source: item.source.clone().map(|source| bounded(source, 128)),
            code: item.code.as_ref().map(|code| match code {
                lsp::NumberOrString::String(text) => bounded(text.clone(), 128),
                lsp::NumberOrString::Number(number) => number.to_string(),
            }),
            related,
        });
    }
    result.items.sort_by(|left, right| {
        let key = |item: &Diagnostic| {
            (
                item.range.line,
                item.range.column,
                item.range.end_line,
                item.range.end_column,
                item.severity,
            )
        };
        key(left)
            .cmp(&key(right))
            .then(left.message.cmp(&right.message))
            .then(left.source.cmp(&right.source))
            .then(left.code.cmp(&right.code))
    });
    result
}
