//! Offline readiness checks shared by the bare-`autonomics` guide and
//! the serve startup gate.
//!
//! Zero network by design. Only non-analysis configuration is checked:
//! the embedding provider the daemon is configured to call.

use i18n::t;

/// The outcome of one readiness category.
#[derive(Debug, Clone)]
pub enum Category {
    /// Ready, with a human-readable summary.
    Ok(String),
    /// Nothing to check (embedding disabled) and why.
    Skipped(String),
    /// The check itself failed (incomplete configuration). Treated as
    /// fatal by [`ReadinessReport::has_fatal_gaps`].
    Failed(String),
}

impl Category {
    fn is_ready(&self) -> bool {
        matches!(self, Category::Ok(_) | Category::Skipped(_))
    }
}

/// The full readiness picture.
#[derive(Debug, Clone)]
pub struct ReadinessReport {
    pub embedding: Category,
}

impl ReadinessReport {
    /// Whether any fatal category blocks daemon startup.
    pub fn has_fatal_gaps(&self) -> bool {
        !self.embedding.is_ready()
    }

    /// Shared human rendering: one line per category.
    pub fn print(&self) {
        print!("{}", self.render());
    }

    /// The same rendering as [`Self::print`], as a string — the daemon
    /// child logs it to the file log (its stdout is closed).
    pub fn render(&self) -> String {
        render_category("embedding", &self.embedding)
    }
}

fn render_category(name: &str, category: &Category) -> String {
    match category {
        Category::Ok(summary) => format!("{name:<8} ok   {summary}\n"),
        Category::Skipped(why) => format!("{name:<8} skip {why}\n"),
        Category::Failed(error) => format!("{name:<8} FAIL {error}\n"),
    }
}

/// Run every readiness category against `config`. Zero network.
pub fn check_readiness(config: &gateway::RuntimeConfig) -> ReadinessReport {
    ReadinessReport {
        embedding: check_embedding(config),
    }
}

/// The embedding provider: when enabled, both the base URL and the
/// model name must be configured. With the feature off the daemon runs
/// on the corpus-fitted BM25 fallback.
fn check_embedding(config: &gateway::RuntimeConfig) -> Category {
    if !config.embedding.enabled {
        return Category::Skipped(t!("cli.diag.embeddingDisabledSkipped").into_owned());
    }
    if config.embedding.base_url.trim().is_empty() || config.embedding.model.trim().is_empty() {
        return Category::Failed(t!("cli.diag.embeddingEmptyFailed").into_owned());
    }
    Category::Ok(
        t!(
            "cli.diag.embeddingOk",
            model = config.embedding.model,
            url = config.embedding.base_url
        )
        .into_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedding_category_decides_has_fatal_gaps() {
        let report = |embedding| ReadinessReport { embedding };

        // Ready, and skipped is ready too (embedding disabled).
        assert!(!report(Category::Ok("fine".into())).has_fatal_gaps());
        assert!(!report(Category::Skipped("disabled".into())).has_fatal_gaps());
        // An incomplete configuration blocks startup.
        assert!(report(Category::Failed("no model".into())).has_fatal_gaps());
    }

    #[test]
    fn render_labels_each_outcome() {
        let report = ReadinessReport {
            embedding: Category::Skipped("embedding disabled".into()),
        };
        assert!(
            report
                .render()
                .starts_with("embedding skip embedding disabled\n")
        );
        let report = ReadinessReport {
            embedding: Category::Failed("no model".into()),
        };
        assert!(report.render().starts_with("embedding FAIL no model\n"));
    }
}
