//! All model operations run in the existing gateway. No second worker or
//! independent model registry is started by the CLI.
use crate::cli::EmbeddingAction;
use color_eyre::eyre::{Result, eyre};

pub async fn run(action: EmbeddingAction) -> Result<()> {
    let client = gateway::GatewayClient::new(
        &gateway::daemon::env_addr(),
        gateway::manager::read_token().as_deref(),
    )?;
    let pin = client.embedding_catalog().await?.builtin_default;
    let output = match action {
        EmbeddingAction::Status => serde_json::to_value(client.embedding_runtime().await?)?,
        EmbeddingAction::Install => {
            let mut job = client.install_embedding(&pin).await?;
            eprintln!("job {}", job.job_id);
            while !job.finished() {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                job = client.embedding_job(&job.job_id).await?;
            }
            if job.phase != "ready" {
                return Err(eyre!("installation {}", job.error.unwrap_or(job.phase)));
            }
            serde_json::to_value(job)?
        }
        EmbeddingAction::Cancel { job_id } => {
            serde_json::to_value(client.cancel_embedding(&job_id).await?)?
        }
        EmbeddingAction::Probe => serde_json::to_value(client.probe_embedding(&pin).await?)?,
        EmbeddingAction::Unload => serde_json::to_value(client.unload_embedding().await?)?,
        EmbeddingAction::Uninstall => serde_json::to_value(client.remove_embedding(&pin).await?)?,
    };
    println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}
