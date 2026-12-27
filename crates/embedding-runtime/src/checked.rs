//! Enforce the registered output contract even when a driver changes after connect.
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

use async_trait::async_trait;
use text_embedding::{
    EmbeddingInput, EmbeddingOutput, TextEmbedder,
    provider::error::{Error, Result},
};

pub(crate) struct CheckedProvider {
    pub inner: Arc<dyn TextEmbedder>,
    pub space_id: String,
    pub dimensions: usize,
}

impl CheckedProvider {
    fn check(&self, output: &EmbeddingOutput) -> Result<()> {
        if output.model_signature != self.space_id {
            return Err(Error::Provider("embedding signature changed".into()));
        }
        if output.vector.len() != self.dimensions {
            return Err(Error::DimensionMismatch {
                expected: self.dimensions,
                actual: output.vector.len(),
            });
        }
        let norm_squared = output.vector.iter().map(|x| x * x).sum::<f32>();
        if !norm_squared.is_finite() || (norm_squared - 1.).abs() > 1e-3 {
            return Err(Error::Provider(
                "expected a finite L2-normalized embedding".into(),
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl TextEmbedder for CheckedProvider {
    fn input_tokens(&self, text: &str) -> Result<usize> {
        self.inner.input_tokens(text)
    }
    fn signature(&self) -> String {
        self.space_id.clone()
    }

    async fn embed(&self, input: &EmbeddingInput) -> Result<EmbeddingOutput> {
        let output = self.inner.embed(input).await?;
        self.check(&output)?;
        Ok(output)
    }

    async fn batch_embed(
        &self,
        inputs: &[EmbeddingInput],
    ) -> Result<BTreeMap<String, EmbeddingOutput>> {
        let mut ids = HashSet::with_capacity(inputs.len());
        if inputs.iter().any(|input| !ids.insert(&input.id)) {
            return Err(Error::Provider("duplicate embedding input id".into()));
        }
        let outputs = self.inner.batch_embed(inputs).await?;
        if outputs.len() != ids.len() {
            return Err(Error::Provider("embedding batch length mismatch".into()));
        }
        for id in ids {
            let output = outputs
                .get(id)
                .ok_or_else(|| Error::MissingVector { id: id.clone() })?;
            self.check(output)?;
        }
        Ok(outputs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use text_embedding::VectorMapTextEmbedder;

    #[tokio::test]
    async fn rejects_invalid_outputs_even_when_dimensions_match() {
        let vectors = BTreeMap::from([
            ("ok".into(), vec![0., 1.]),
            ("wrong".into(), vec![1.]),
            ("nan".into(), vec![0., f32::NAN]),
            ("zero".into(), vec![0., 0.]),
            ("unnormalized".into(), vec![0., 2.]),
        ]);
        let mut provider = CheckedProvider {
            inner: Arc::new(VectorMapTextEmbedder::new("pinned", vectors)),
            space_id: "pinned".into(),
            dimensions: 2,
        };
        let valid = EmbeddingInput::new("ok", "");
        provider.embed(&valid).await.unwrap();
        for id in ["wrong", "nan", "zero", "unnormalized"] {
            let bad = EmbeddingInput::new(id, "");
            assert!(provider.embed(&bad).await.is_err());
            assert!(provider.batch_embed(&[valid.clone(), bad]).await.is_err());
        }
        provider.space_id = "other".into();
        assert!(provider.embed(&valid).await.is_err());
    }
}
