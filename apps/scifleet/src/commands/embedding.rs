//! All model operations run in the existing gateway. No second worker or
//! independent model registry is started by the CLI.
use crate::cli::{EmbeddingAction, WikiIndexCommand};
use color_eyre::eyre::{Result, eyre};

pub async fn run(action: EmbeddingAction) -> Result<()> {
    let client = gateway::GatewayClient::new(
        &gateway::daemon::env_addr(),
        gateway::manager::read_token().as_deref(),
    )?;
    let pin = client.embedding_catalog().await?.builtin_default;
    let output = match action {
        EmbeddingAction::Index { command, .. } => match command {
            WikiIndexCommand::Status => client.wiki_semantic_status().await?,
            WikiIndexCommand::Plan { no_md, no_notes } => {
                client
                    .wiki_semantic_plan(&gateway::proto::WikiSelection {
                        profile: client.embedding_profiles().await?.default_profile,
                        include_md: !no_md,
                        include_notes: !no_notes,
                    })
                    .await?
            }
            WikiIndexCommand::Enable { plan_id, revision } => {
                client.wiki_semantic_commit(revision, &plan_id).await?
            }
            WikiIndexCommand::Maintain { action, revision } => {
                client.wiki_semantic_maintenance(revision, &action).await?
            }
            WikiIndexCommand::Search {
                query,
                tag,
                fallback,
            } => {
                client
                    .wiki_search_v2(&gateway::proto::WikiSearch {
                        query,
                        tags: tag,
                        limit: 10,
                        since: None,
                        until: None,
                        mode: gateway::proto::WikiMode::Hybrid,
                        fallback: if fallback {
                            gateway::proto::WikiFallback::Lexical
                        } else {
                            gateway::proto::WikiFallback::Error
                        },
                    })
                    .await?
            }
        },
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
