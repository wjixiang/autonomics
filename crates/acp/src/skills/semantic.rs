//! Opt-in session-local Ollama scoring. Warm only the catalog in the
//! background. A user's task is embedded once on the foreground path.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use text_embedding::{EmbeddingInput, EmbeddingOutput, OllamaEmbedder, TextEmbedder, cosine};
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use super::routing::Candidate;

const MAX_SKILLS: usize = 256;
const MAX_DIMENSIONS: usize = 4096;
const QUERY_TIMEOUT: Duration = Duration::from_millis(350);

type Catalog = HashMap<String, (String, EmbeddingOutput)>;

pub(crate) struct SkillEmbeddings {
    provider: Arc<dyn TextEmbedder>,
    catalog: Arc<Mutex<Catalog>>,
    stopped: CancellationToken,
}

impl Drop for SkillEmbeddings {
    fn drop(&mut self) {
        self.stopped.cancel();
    }
}

impl SkillEmbeddings {
    pub(crate) fn new(model: &str) -> Self {
        Self {
            provider: Arc::new(OllamaEmbedder::new("http://127.0.0.1:11434", model)),
            catalog: Arc::default(),
            stopped: CancellationToken::new(),
        }
    }

    pub(crate) async fn scores(
        &self,
        task: &str,
        candidates: &[Candidate],
    ) -> HashMap<String, f32> {
        if task.trim().is_empty() || candidates.is_empty() || candidates.len() > MAX_SKILLS {
            return HashMap::new();
        }
        // The warm-up holds the lock. Later turns fall back immediately
        // instead of queueing another batch or waiting for one in progress.
        let Ok(mut catalog) = self.catalog.clone().try_lock_owned() else {
            return HashMap::new();
        };
        let mut docs = HashMap::new();
        for skill in candidates {
            docs.entry(skill.name.as_str()).or_insert_with(|| {
                let summary: String = skill
                    .description
                    .as_deref()
                    .unwrap_or_default()
                    .chars()
                    .take(1024)
                    .collect();
                format!("{}: {summary}", skill.name)
            });
        }
        catalog.retain(|name, (text, _)| docs.get(name.as_str()) == Some(text));
        if catalog.len() < docs.len() {
            let missing: Vec<_> = docs
                .into_iter()
                .filter(|(name, _)| !catalog.contains_key(*name))
                .map(|(name, text)| EmbeddingInput::new(name, text))
                .collect();
            let provider = self.provider.clone();
            let stopped = self.stopped.clone();
            tokio::spawn(async move {
                let warm = async {
                    for batch in missing.chunks(32) {
                        let Ok(mut vectors) = provider.batch_embed(batch).await else {
                            break;
                        };
                        for doc in batch {
                            if let Some(vector) = vectors.remove(&doc.id)
                                && vector.vector.len() <= MAX_DIMENSIONS
                            {
                                catalog.insert(doc.id.clone(), (doc.text.clone(), vector));
                            }
                        }
                    }
                };
                tokio::select! {
                    _ = stopped.cancelled() => {}
                    _ = timeout(Duration::from_secs(45), warm) => {}
                }
            });
            return HashMap::new();
        }
        let input = EmbeddingInput::new("task", task.chars().take(4096).collect::<String>());
        let Ok(Ok(query)) = timeout(QUERY_TIMEOUT, self.provider.embed(&input)).await else {
            return HashMap::new();
        };
        catalog
            .iter()
            .filter_map(|(name, (_, doc))| {
                let score = cosine(&query.vector, &doc.vector).ok()?;
                (doc.model_signature == query.model_signature && score.is_finite())
                    .then(|| (name.clone(), score))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(name: &str, description: &str) -> Candidate {
        Candidate {
            name: name.into(),
            description: Some(description.into()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn cold_catalog_falls_back_and_only_caches_current_descriptions() {
        let scorer = SkillEmbeddings {
            provider: Arc::new(text_embedding::Bm25TextEmbedder::unfitted()),
            catalog: Arc::default(),
            stopped: CancellationToken::new(),
        };
        let mut skills = [
            skill("atlas", "lunar geology"),
            skill("weather", "cloud cover"),
        ];
        assert!(scorer.scores("lunar geology", &skills).await.is_empty());
        assert_eq!(scorer.catalog.lock().await.len(), 2);
        let scores = scorer.scores("lunar geology", &skills).await;
        assert!(scores["atlas"] > scores["weather"]);
        skills[0].description = Some("oceans".into());
        assert!(scorer.scores("private task", &skills[..1]).await.is_empty());
        let catalog = scorer.catalog.lock().await;
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog["atlas"].0, "atlas: oceans");
    }

    #[tokio::test]
    #[ignore = "requires the local qwen3-embedding:0.6b model"]
    async fn local_ollama_scores_cross_language_descriptions() {
        let scorer = SkillEmbeddings::new("qwen3-embedding:0.6b");
        let skills = [
            skill("atlas", "Geographical maps of the world"),
            skill("music", "Classical piano composition"),
        ];
        let task = "请创作一首优美的钢琴曲";
        assert!(scorer.scores(task, &skills).await.is_empty());
        assert_eq!(scorer.catalog.lock().await.len(), 2);
        let scores = scorer.scores(task, &skills).await;
        assert!(scores["music"] > scores["atlas"]);
    }
}
